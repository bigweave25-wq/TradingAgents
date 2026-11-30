import { completedBars } from "../core/clock.ts";
import type { Ledger, ProposalRow } from "../core/db.ts";
import type { Bar, DeskConfig, Outcome } from "../core/types.ts";
import { type DailyBarsProvider, DataError } from "../data/provider.ts";
import { gradeDay } from "../engine/grade.ts";
import { deskState } from "./state.ts";

export interface ReviewResult {
  graded: { proposal: ProposalRow; worst: Outcome; best: Outcome }[];
  skipped: string[];
  halted: boolean;
}

/**
 * Grades every logged idea whose session has finished: alerts, vetoed ideas and challengers' shadow
 * ideas alike, so the film room can see what the filters passed on. Then checks the drawdown halt.
 */
export async function review(
  ledger: Ledger,
  config: DeskConfig,
  provider: DailyBarsProvider,
  now = new Date(),
): Promise<ReviewResult> {
  const open = ledger.ungraded();
  const result: ReviewResult = { graded: [], skipped: [], halted: false };
  if (open.length === 0) return result;

  const symbols = [...new Set(open.map((p) => p.symbol))];
  const earliest = open.map((p) => p.basedOn).sort()[0];
  const bars = new Map<string, Bar[]>();
  for (const symbol of symbols) {
    try {
      bars.set(symbol, completedBars(await provider.dailyBars(symbol, earliest), now));
    } catch (error) {
      if (!(error instanceof DataError)) throw error;
      result.skipped.push(`${symbol}: ${error.message}`);
    }
  }

  for (const p of open) {
    const next = bars.get(p.symbol)?.find((b) => b.date > p.basedOn);
    if (!next) continue;
    const worst = gradeDay(p.id, p, next, config.costs, "worst");
    const best = gradeDay(p.id, p, next, config.costs, "best");
    ledger.saveOutcome(worst);
    ledger.saveOutcome(best);
    result.graded.push({ proposal: p, worst, best });
  }

  const state = deskState(ledger, config, "", now);
  const drawdown = state.peakEquity > 0 ? (state.peakEquity - state.equity) / state.peakEquity : 0;
  if (drawdown >= config.risk.drawdownHaltPct / 100 && ledger.getState("halted") !== "on") {
    ledger.setState("halted", "on");
    result.halted = true;
  }
  return result;
}
