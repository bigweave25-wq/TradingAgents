import type { Bar, DeskConfig, Recipe } from "../core/types.ts";
import { type ReplayOptions, replay } from "./backtest.ts";
import { seeded } from "./stats.ts";

/**
 * One synthetic price history: the real days' moves, cut into blocks of consecutive days and drawn at
 * random with replacement, then chained from the real starting price. Each day keeps its own shape (gap,
 * high, low and close relative to its open), and a block keeps a few days of trend or chop together.
 * Dates stay the real ones, so calendars and the regime check still line up.
 */
export function synthetic(bars: readonly Bar[], rand: () => number, blockLen = 5): Bar[] {
  if (bars.length < 2) return [...bars];
  const first = bars[0] as Bar;
  // The moves of days 1..n-1, each relative to the close before it.
  const moves = bars.slice(1).map((b, i) => {
    const prev = (bars[i] as Bar).close;
    return {
      gap: b.open / prev,
      high: b.high / b.open,
      low: b.low / b.open,
      close: b.close / b.open,
      volume: b.volume,
    };
  });
  const out: Bar[] = [first];
  let prevClose = first.close;
  while (out.length < bars.length) {
    const start = Math.floor(rand() * moves.length);
    for (let j = 0; j < blockLen && out.length < bars.length; j++) {
      const m = moves[(start + j) % moves.length] as (typeof moves)[number];
      const open = prevClose * m.gap;
      const bar: Bar = {
        date: (bars[out.length] as Bar).date,
        open,
        high: open * m.high,
        low: open * m.low,
        close: open * m.close,
        volume: m.volume,
      };
      out.push(bar);
      prevClose = bar.close;
    }
  }
  return out;
}

export interface MonteCarloResult {
  recipeId: string;
  runs: number;
  /** Average R per trade in each run that traded. */
  runAvgR: number[];
  medianAvgR: number | null;
  /** Share of runs with a positive average R. */
  positiveShare: number | null;
  /** The worst 10% of runs start here. */
  p10AvgR: number | null;
}

const pick = (sorted: number[], q: number) =>
  sorted.length ? (sorted[Math.floor(q * (sorted.length - 1))] as number) : null;

/**
 * Scores a recipe on many synthetic histories instead of the one real one: a recipe that only worked
 * because of the exact order of the past shows up as a wide spread with a weak middle. Seeded, so the
 * same inputs give the same answer.
 */
export function monteCarlo(
  recipe: Recipe,
  series: ReadonlyMap<string, readonly Bar[]>,
  config: DeskConfig,
  from: string,
  to: string,
  runs = 50,
  seed = 1,
  blockLen = 5,
  opts: ReplayOptions = {},
): MonteCarloResult {
  const rand = seeded(seed);
  const runAvgR: number[] = [];
  for (let k = 0; k < runs; k++) {
    const fake = new Map<string, Bar[]>();
    for (const [symbol, bars] of series) fake.set(symbol, synthetic(bars, rand, blockLen));
    const trades = replay(recipe, fake, config, from, to, null, opts).filter((t) => t.worst.fill !== null);
    if (trades.length) runAvgR.push(trades.reduce((s, t) => s + t.worst.r, 0) / trades.length);
  }
  const sorted = [...runAvgR].sort((a, b) => a - b);
  return {
    recipeId: recipe.id,
    runs,
    runAvgR,
    medianAvgR: pick(sorted, 0.5),
    positiveShare: runAvgR.length ? runAvgR.filter((r) => r > 0).length / runAvgR.length : null,
    p10AvgR: pick(sorted, 0.1),
  };
}
