import type { Outcome } from "./types.ts";

export interface Graded {
  symbol: string;
  side: string;
  setup: string;
  outcome: Outcome;
}

export interface Summary {
  alerts: number;
  filled: number;
  noFill: number;
  gapSkip: number;
  targets: number;
  stops: number;
  closes: number;
  wins: number;
  winRate: number | null;
  avgR: number | null;
  totalR: number;
  profitFactor: number | null;
  maxDrawdownR: number;
  pnl: number;
  maxDrawdownPnl: number;
  bestR: number | null;
  worstR: number | null;
}

/** Summarizes graded alerts. Drawdowns follow trade date order. */
export function summarize(items: readonly Graded[]): Summary {
  const sorted = [...items].sort((a, b) => a.outcome.tradeDate.localeCompare(b.outcome.tradeDate));
  const filled = sorted.filter((g) => g.outcome.fill !== null);
  const rs = filled.map((g) => g.outcome.r);
  const gains = rs.filter((r) => r > 0).reduce((a, b) => a + b, 0);
  const losses = -rs.filter((r) => r < 0).reduce((a, b) => a + b, 0);

  let cumR = 0;
  let peakR = 0;
  let ddR = 0;
  let cumP = 0;
  let peakP = 0;
  let ddP = 0;
  for (const g of filled) {
    cumR += g.outcome.r;
    peakR = Math.max(peakR, cumR);
    ddR = Math.max(ddR, peakR - cumR);
    cumP += g.outcome.pnl;
    peakP = Math.max(peakP, cumP);
    ddP = Math.max(ddP, peakP - cumP);
  }

  const count = (status: Outcome["status"]) => sorted.filter((g) => g.outcome.status === status).length;
  const wins = rs.filter((r) => r > 0).length;
  return {
    alerts: sorted.length,
    filled: filled.length,
    noFill: count("no_fill"),
    gapSkip: count("gap_skip"),
    targets: count("target"),
    stops: count("stop"),
    closes: count("close"),
    wins,
    winRate: filled.length ? wins / filled.length : null,
    avgR: filled.length ? cumR / filled.length : null,
    totalR: cumR,
    profitFactor: losses > 0 ? gains / losses : gains > 0 ? Number.POSITIVE_INFINITY : null,
    maxDrawdownR: ddR,
    pnl: Math.round(cumP * 100) / 100,
    maxDrawdownPnl: Math.round(ddP * 100) / 100,
    bestR: rs.length ? Math.max(...rs) : null,
    worstR: rs.length ? Math.min(...rs) : null,
  };
}

export function groupBy<T>(items: readonly T[], key: (item: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const k = key(item);
    const list = groups.get(k);
    if (list) list.push(item);
    else groups.set(k, [item]);
  }
  return groups;
}
