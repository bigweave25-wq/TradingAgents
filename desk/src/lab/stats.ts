import type { Outcome } from "../core/types.ts";

export interface Summary {
  ideas: number;
  filled: number;
  noFill: number;
  expired: number;
  target2: number;
  target1: number;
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
}

/** Summarizes graded outcomes. Drawdowns follow trade date order. */
export function summarize(outcomes: readonly Outcome[]): Summary {
  const sorted = [...outcomes].sort((a, b) => a.tradeDate.localeCompare(b.tradeDate));
  const filled = sorted.filter((o) => o.fill !== null);
  const rs = filled.map((o) => o.r);
  const gains = rs.filter((r) => r > 0).reduce((a, b) => a + b, 0);
  const losses = -rs.filter((r) => r < 0).reduce((a, b) => a + b, 0);

  let cumR = 0;
  let peakR = 0;
  let ddR = 0;
  let cumP = 0;
  let peakP = 0;
  let ddP = 0;
  for (const o of filled) {
    cumR += o.r;
    peakR = Math.max(peakR, cumR);
    ddR = Math.max(ddR, peakR - cumR);
    cumP += o.pnl;
    peakP = Math.max(peakP, cumP);
    ddP = Math.max(ddP, peakP - cumP);
  }
  const count = (status: Outcome["status"]) => sorted.filter((o) => o.status === status).length;
  const wins = rs.filter((r) => r > 0).length;
  return {
    ideas: sorted.length,
    filled: filled.length,
    noFill: count("no_fill"),
    expired: count("expired"),
    target2: count("target2"),
    target1: count("target1"),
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

/** A small seeded random number generator, so a baseline run can be repeated exactly. */
export function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

/**
 * A cautious floor for the mean: the given lower percentile (5% by default) of the means of many
 * resamples drawn with replacement. Seeded, so the same numbers always give the same floor.
 */
export function bootstrapLowerMean(
  xs: readonly number[],
  lower = 0.05,
  runs = 2000,
  seed = 1,
): number | null {
  if (xs.length < 2) return null;
  const rand = seeded(seed);
  const means: number[] = [];
  for (let k = 0; k < runs; k++) {
    let sum = 0;
    for (let i = 0; i < xs.length; i++) sum += xs[Math.floor(rand() * xs.length)] as number;
    means.push(sum / xs.length);
  }
  means.sort((a, b) => a - b);
  return means[Math.floor(lower * runs)] ?? null;
}
