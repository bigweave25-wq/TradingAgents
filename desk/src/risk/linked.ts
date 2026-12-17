import type { Ledger } from "../core/db.ts";
import type { Bar, Side } from "../core/types.ts";

/**
 * Linked trades. Two longs on stocks that move together (NVDA and AMD) are one bet at twice the size.
 * A new trade is refused when it is on the same side as an open one and either moves with it (daily
 * returns correlated 0.8 or more over the last 60 sessions) or is in the same sector (the SEC industry
 * group saved for yardsticks) and correlated 0.6 or more. Free data only: the day's bars and saved sectors.
 */
export const LINKED = {
  lookback: 60,
  minCorrelation: 0.8,
  sameSectorCorrelation: 0.6,
  /** Fewer shared sessions than this and no correlation is claimed. */
  minSessions: 30,
} as const;

export interface Position {
  symbol: string;
  side: Side;
}

/** Correlation of daily close-to-close returns on the sessions both have, the latest `lookback`. */
export function correlation(
  a: readonly Bar[],
  b: readonly Bar[],
  lookback: number = LINKED.lookback,
): number | null {
  const returns = (bars: readonly Bar[]) => {
    const m = new Map<string, number>();
    for (let i = 1; i < bars.length; i++) {
      const prev = (bars[i - 1] as Bar).close;
      const bar = bars[i] as Bar;
      if (prev > 0) m.set(bar.date, bar.close / prev - 1);
    }
    return m;
  };
  const ra = returns(a);
  const rb = returns(b);
  const dates = [...ra.keys()]
    .filter((d) => rb.has(d))
    .sort()
    .slice(-lookback);
  if (dates.length < LINKED.minSessions) return null;
  const xs = dates.map((d) => ra.get(d) as number);
  const ys = dates.map((d) => rb.get(d) as number);
  const mean = (v: number[]) => v.reduce((s, x) => s + x, 0) / v.length;
  const mx = mean(xs);
  const my = mean(ys);
  let sxy = 0;
  let sxx = 0;
  let syy = 0;
  for (let i = 0; i < xs.length; i++) {
    const dx = (xs[i] as number) - mx;
    const dy = (ys[i] as number) - my;
    sxy += dx * dy;
    sxx += dx * dx;
    syy += dy * dy;
  }
  if (sxx === 0 || syy === 0) return null;
  return sxy / Math.sqrt(sxx * syy);
}

/** Why `p` is too closely linked to one of the open positions, in plain words, or null. */
export function linkedTo(
  p: Position,
  open: readonly Position[],
  bars: ReadonlyMap<string, readonly Bar[]>,
  sector: (symbol: string) => string | null,
  maxCorrelation: number = LINKED.minCorrelation,
): string | null {
  const mine = bars.get(p.symbol);
  const mySector = sector(p.symbol) || null;
  for (const o of open) {
    if (o.side !== p.side || o.symbol === p.symbol) continue;
    const theirs = bars.get(o.symbol);
    const c = mine && theirs ? correlation(mine, theirs) : null;
    const corr = c === null ? "" : `, correlation ${c.toFixed(2)} over ${LINKED.lookback} sessions`;
    if (c !== null && c >= maxCorrelation)
      return `moves with open ${o.symbol} ${o.side}${corr}: one bet at twice the size`;
    const sameSector = mySector !== null && mySector === (sector(o.symbol) || null);
    if (sameSector && c !== null && c >= Math.min(LINKED.sameSectorCorrelation, maxCorrelation))
      return `same sector as open ${o.symbol} ${o.side}${corr}: one bet at twice the size`;
  }
  return null;
}

/**
 * The bars the linked check needs: `have`, plus the open positions' bars it lacks, loaded once each.
 * A stock whose bars can't be loaded is listed in `errors` and simply has no correlation.
 */
export async function withOpenBars(
  have: ReadonlyMap<string, readonly Bar[]>,
  open: readonly Position[],
  load: (symbol: string) => Promise<readonly Bar[]>,
): Promise<{ bars: Map<string, readonly Bar[]>; errors: string[] }> {
  const bars = new Map(have);
  const errors: string[] = [];
  for (const o of open) {
    if (bars.has(o.symbol)) continue;
    try {
      bars.set(o.symbol, await load(o.symbol));
    } catch (error) {
      errors.push(`${o.symbol} (open trade, for the linked check): ${(error as Error).message}`);
    }
  }
  return { bars, errors };
}

/** Today's alerts, every bucket in the stock account, counted as open positions. */
export function todaysPositions(ledger: Ledger, session: string): Position[] {
  return ledger.alertsFor(session).flatMap((a) => {
    const p = ledger.proposal(a.proposalId);
    return p ? [{ symbol: p.symbol, side: p.side }] : [];
  });
}

/** Positions still open from earlier sessions: alerted, multi-day, not graded yet. */
export function carriedPositions(
  ledger: Ledger,
  session: string,
  holdOf: (recipeId: string) => number,
): Position[] {
  return ledger
    .ungraded()
    .filter((p) => p.status === "alerted" && p.basedOn < session && holdOf(p.recipeId) > 1)
    .map((p) => ({ symbol: p.symbol, side: p.side }));
}

/**
 * Clones: funds and shares whose prices move as one (SPY, VOO, IVV, SPLG and VTI all track the broad
 * market; GOOG and GOOGL are one company). The same rule firing on the same side of several of them is
 * one bet made many times, so only the first idea of each such group is kept, the strongest when the
 * ideas come strongest first. Ideas of different rules or sides are never merged.
 */
export const CLONE_CORRELATION = 0.95;

export interface CloneDrop<T> {
  idea: T;
  /** The kept idea it copies. */
  of: string;
  correlation: number;
}

export function dropClones<T extends { symbol: string; side: Side; recipeId: string }>(
  ideas: readonly T[],
  bars: ReadonlyMap<string, readonly Bar[]> | ((idea: T) => readonly Bar[] | undefined),
  min: number = CLONE_CORRELATION,
): { kept: T[]; dropped: CloneDrop<T>[] } {
  const barsOf = (i: T) => (typeof bars === "function" ? bars(i) : bars.get(i.symbol));
  const kept: T[] = [];
  const dropped: CloneDrop<T>[] = [];
  for (const idea of ideas) {
    const mine = barsOf(idea);
    let match: CloneDrop<T> | null = null;
    if (mine) {
      for (const k of kept) {
        if (k.recipeId !== idea.recipeId || k.side !== idea.side || k.symbol === idea.symbol) continue;
        const theirs = barsOf(k);
        const c = theirs ? correlation(mine, theirs) : null;
        if (c !== null && c >= min) {
          match = { idea, of: k.symbol, correlation: Math.round(c * 100) / 100 };
          break;
        }
      }
    }
    if (match) dropped.push(match);
    else kept.push(idea);
  }
  return { kept, dropped };
}
