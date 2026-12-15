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

/** The standard normal cumulative distribution (Abramowitz and Stegun 7.1.26, error under 1.5e-7). */
export function normalCdf(z: number): number {
  const x = Math.abs(z) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * x);
  const y =
    1 -
    ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) *
      t *
      Math.exp(-x * x);
  return z >= 0 ? (1 + y) / 2 : (1 - y) / 2;
}

/** The inverse of `normalCdf` (Acklam's rational approximation, relative error under 1.2e-9). */
export function normalInv(p: number): number {
  if (!(p > 0 && p < 1)) return p <= 0 ? Number.NEGATIVE_INFINITY : Number.POSITIVE_INFINITY;
  const a = [
    -39.69683028665376, 220.9460984245205, -275.9285104469687, 138.357751867269, -30.66479806614716,
    2.506628277459239,
  ];
  const b = [
    -54.47609879822406, 161.5858368580409, -155.6989798598866, 66.80131188771972, -13.28068155288572,
  ];
  const c = [
    -0.007784894002430293, -0.3223964580411365, -2.400758277161838, -2.549732539343734, 4.374664141464968,
    2.938163982698783,
  ];
  const d = [0.007784695709041462, 0.3224671290700398, 2.445134137142996, 3.754408661907416];
  const [a0, a1, a2, a3, a4, a5] = a as [number, number, number, number, number, number];
  const [b0, b1, b2, b3, b4] = b as [number, number, number, number, number];
  const [c0, c1, c2, c3, c4, c5] = c as [number, number, number, number, number, number];
  const [d0, d1, d2, d3] = d as [number, number, number, number];
  const tail = (q: number) =>
    (((((c0 * q + c1) * q + c2) * q + c3) * q + c4) * q + c5) / ((((d0 * q + d1) * q + d2) * q + d3) * q + 1);
  if (p < 0.02425) return tail(Math.sqrt(-2 * Math.log(p)));
  if (p > 1 - 0.02425) return -tail(Math.sqrt(-2 * Math.log(1 - p)));
  const q = p - 0.5;
  const r = q * q;
  return (
    ((((((a0 * r + a1) * r + a2) * r + a3) * r + a4) * r + a5) * q) /
    (((((b0 * r + b1) * r + b2) * r + b3) * r + b4) * r + 1)
  );
}

export interface DeflatedSharpe {
  /** Per-trade Sharpe ratio of the R multiples (mean over standard deviation). */
  sharpe: number;
  /** The Sharpe ratio the best of `trials` tries would show by luck alone, with no real edge. */
  luckBar: number;
  /** The chance the true Sharpe ratio is above zero after allowing for every try: 0.95 or more is strong. */
  probability: number;
  trials: number;
  trades: number;
}

/**
 * Bailey and López de Prado's deflated Sharpe ratio: how likely an edge is real once you allow for how
 * many variants were tried (the trial ledger) and for skewed, fat-tailed results. With one try it is the
 * probabilistic Sharpe ratio. Null with fewer than 10 trades or no spread in the results.
 * https://www.davidhbailey.com/dhbpapers/deflated-sharpe.pdf
 */
export function deflatedSharpe(rs: readonly number[], trials: number): DeflatedSharpe | null {
  const n = rs.length;
  if (n < 10) return null;
  const mean = rs.reduce((a, b) => a + b, 0) / n;
  const m2 = rs.reduce((s, x) => s + (x - mean) ** 2, 0) / n;
  if (!(m2 > 0)) return null;
  const sd = Math.sqrt(m2);
  const skew = rs.reduce((s, x) => s + ((x - mean) / sd) ** 3, 0) / n;
  const kurt = rs.reduce((s, x) => s + ((x - mean) / sd) ** 4, 0) / n;
  const sharpe = mean / sd;
  const k = Math.max(1, Math.round(trials));
  // Expected best Sharpe of k tries with no edge, each estimated from n trades (variance about 1/(n-1)).
  const gamma = 0.5772156649;
  const luckBar =
    k === 1
      ? 0
      : Math.sqrt(1 / (n - 1)) *
        ((1 - gamma) * normalInv(1 - 1 / k) + gamma * normalInv(1 - 1 / (k * Math.E)));
  const spread = 1 - skew * sharpe + ((kurt - 1) / 4) * sharpe * sharpe;
  const probability = spread > 0 ? normalCdf(((sharpe - luckBar) * Math.sqrt(n - 1)) / Math.sqrt(spread)) : 0;
  return { sharpe, luckBar, probability, trials: k, trades: n };
}

/** Peak-to-trough fall of a running total of R, in R. */
export function drawdownR(rs: readonly number[]): number {
  let total = 0;
  let peak = 0;
  let worst = 0;
  for (const r of rs) {
    total += r;
    peak = Math.max(peak, total);
    worst = Math.max(worst, peak - total);
  }
  return Math.round(worst * 100) / 100;
}
