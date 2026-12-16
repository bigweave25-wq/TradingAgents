import type { Bar, Proposal } from "../core/types.ts";

/**
 * The likely price range: where a stock closed 5, 20 and 60 sessions later in 80% of its own past, from
 * its last year of daily closes, and how often that range was right when drawn before. Free data only
 * (the day's bars). Used to sanity-check a target: one beyond even the 5-day range is a stretch for a day
 * trade. A guide, not a forecast: it is what the stock has done, not what it will do.
 */
export const RANGE = {
  horizons: [5, 20, 60] as const,
  /** The middle share of past moves the range covers. */
  coverage: 0.8,
  /** Sessions of history a range is drawn from. */
  lookback: 250,
  /** Fewer past moves than this and no range is drawn. */
  minSamples: 40,
  /** Past ranges checked for the hit rate. */
  checks: 12,
  /** Fewer checks than this and no hit rate is shown: "held 1/2" says nothing. */
  minChecks: 8,
} as const;

export interface LikelyRange {
  days: number;
  low: number;
  high: number;
}

function quantile(sorted: readonly number[], q: number): number {
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  const a = sorted[lo] as number;
  const b = sorted[hi] as number;
  return a + (b - a) * (pos - lo);
}

/** The range drawn on the close of `bars[end]`, from the closes up to it only. */
export function likelyRange(bars: readonly Bar[], days: number, end = bars.length - 1): LikelyRange | null {
  const start = Math.max(0, end - RANGE.lookback);
  const moves: number[] = [];
  for (let i = start; i + days <= end; i++) {
    const a = (bars[i] as Bar).close;
    const b = (bars[i + days] as Bar).close;
    if (a > 0 && b > 0) moves.push(Math.log(b / a));
  }
  if (moves.length < RANGE.minSamples) return null;
  moves.sort((x, y) => x - y);
  const tail = (1 - RANGE.coverage) / 2;
  const close = (bars[end] as Bar).close;
  const round = (x: number) => Math.round(x * 100) / 100;
  return {
    days,
    low: round(close * Math.exp(quantile(moves, tail))),
    high: round(close * Math.exp(quantile(moves, 1 - tail))),
  };
}

/** How often past ranges held: the close `days` later inside the range drawn back then. */
export function calibration(bars: readonly Bar[], days: number): { hits: number; tries: number } | null {
  let hits = 0;
  let tries = 0;
  for (let end = bars.length - 1 - days; end >= 0 && tries < RANGE.checks; end -= days) {
    const r = likelyRange(bars, days, end);
    if (!r) break;
    const later = (bars[end + days] as Bar).close;
    tries++;
    if (later >= r.low && later <= r.high) hits++;
  }
  return tries ? { hits, tries } : null;
}

/** One line for an alert: the 5/20/60-day ranges, their past hit rates, and whether target 1 is a stretch. */
export function rangeLine(p: Pick<Proposal, "target1" | "side">, bars: readonly Bar[]): string | null {
  const parts: string[] = [];
  let five: LikelyRange | null = null;
  for (const days of RANGE.horizons) {
    const r = likelyRange(bars, days);
    if (!r) continue;
    if (days === 5) five = r;
    const c = calibration(bars, days);
    const held = c && c.tries >= RANGE.minChecks ? ` (held ${c.hits}/${c.tries} before)` : "";
    parts.push(`${days}d $${r.low.toFixed(2)}-$${r.high.toFixed(2)}${held}`);
  }
  if (!parts.length) return null;
  const stretch =
    five && (p.side === "long" ? p.target1 > five.high : p.target1 < five.low)
      ? `; target 1 $${p.target1.toFixed(2)} is beyond even the 5-day range: a stretch for this hold`
      : "";
  return `Likely range (${RANGE.coverage * 100}% of its past moves): ${parts.join(", ")}${stretch}`;
}
