import type { GradedRow } from "../core/db.ts";

/**
 * The trade autopsy: for each recipe's filled, graded ideas, how far price went its way (MFE) and against
 * it (MAE) before the exit, in R, and how much of the best price the exit kept. A recipe that keeps
 * little of a large MFE, or whose losers were often +1R first, is a case for the Doctor's exit tests
 * (break-even stop, trailing stop). Daily bars: the best price may have come after the stop on the day.
 */
export interface Autopsy {
  recipeId: string;
  trades: number;
  avgR: number;
  avgMfeR: number;
  avgMaeR: number;
  /** Average R over average MFE: the share of the best price kept (null when MFE is about zero). */
  capture: number | null;
  /** Share of losing trades that had been at least +1R first. */
  gaveBack: number | null;
}

export const AUTOPSY = { minTrades: 10 } as const;

const mean = (xs: readonly number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
const r2 = (x: number) => Math.round(x * 100) / 100;

export function autopsy(rows: readonly GradedRow[]): Autopsy[] {
  const by = new Map<string, GradedRow["worst"][]>();
  for (const g of rows) {
    const o = g.worst;
    if (o.fill === null || o.mfeR == null || o.maeR == null) continue;
    by.set(g.proposal.recipeId, [...(by.get(g.proposal.recipeId) ?? []), o]);
  }
  const out: Autopsy[] = [];
  for (const [recipeId, os] of by) {
    if (os.length < AUTOPSY.minTrades) continue;
    const avgR = mean(os.map((o) => o.r));
    const avgMfeR = mean(os.map((o) => o.mfeR as number));
    const losers = os.filter((o) => o.r < 0);
    out.push({
      recipeId,
      trades: os.length,
      avgR: r2(avgR),
      avgMfeR: r2(avgMfeR),
      avgMaeR: r2(mean(os.map((o) => o.maeR as number))),
      capture: avgMfeR > 0.05 ? r2(avgR / avgMfeR) : null,
      gaveBack: losers.length
        ? r2(losers.filter((o) => (o.mfeR as number) >= 1).length / losers.length)
        : null,
    });
  }
  return out.sort((a, b) => b.trades - a.trades);
}

const pct = (x: number | null) => (x === null ? "n/a" : `${Math.round(x * 100)}%`);

export function autopsyLine(a: Autopsy, name = a.recipeId): string {
  return `${name}: ${a.trades} trades, best price reached ${a.avgMfeR}R on average, worst ${a.avgMaeR}R against, kept ${pct(a.capture)} of the best price; ${pct(a.gaveBack)} of losers were +1R first`;
}
