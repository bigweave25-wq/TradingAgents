import type { Bar, Genes, Proposal, Recipe } from "../core/types.ts";
import { atr, highestHigh, lowestLow, sma } from "./indicators.ts";

/** What a setup returns: a proposal before the desk gives it ids. */
export type Idea = Omit<Proposal, "id" | "runId">;

/**
 * A setup reads the finished bars up to and including the last one and returns a plan for the next
 * session, or null. It sees nothing after the last bar, so replays cannot peek at the future.
 */
export type Setup = (symbol: string, bars: readonly Bar[], recipe: Recipe) => Idea | null;

const round = (x: number) => Math.round(x * 100) / 100;

/**
 * Trend breakout (long) or breakdown (short):
 * - long: close above the fast average, which is above the slow one, within `nearExtremePct` of the
 *   lookback high. Entry range starts just above yesterday's high.
 * - short: the mirror image, near the lookback low, below yesterday's low.
 */
const trendExtreme: Setup = (symbol, bars, recipe) => {
  const g = recipe.genes;
  const need = Math.max(g.trendSlow, g.atrPeriod + 1, g.breakoutLookback, 20);
  if (bars.length < need) return null;
  const last = bars[bars.length - 1] as Bar;
  const closes = bars.map((b) => b.close);
  const fast = sma(closes, g.trendFast);
  const slow = sma(closes, g.trendSlow);
  const range = atr(bars, g.atrPeriod);
  const avgVolume = sma(
    bars.map((b) => b.volume),
    20,
  );
  if (fast === null || slow === null || range === null || avgVolume === null || range <= 0) return null;
  if (last.close < g.minPrice || avgVolume < g.minAvgVolume) return null;
  const near = g.nearExtremePct / 100;

  if (g.side === "long") {
    if (!(last.close > fast && fast > slow)) return null;
    const high = highestHigh(bars, g.breakoutLookback);
    if (last.close < high * (1 - near)) return null;
    return levels(symbol, recipe, last, range, avgVolume, (last.close - slow) / range, {
      why:
        `close ${last.close.toFixed(2)} above its ${g.trendFast}-day (${fast.toFixed(2)}) and ` +
        `${g.trendSlow}-day (${slow.toFixed(2)}) averages, near its ${g.breakoutLookback}-day high ` +
        `${high.toFixed(2)}; ATR ${range.toFixed(2)}`,
    });
  }
  if (!(last.close < fast && fast < slow)) return null;
  const low = lowestLow(bars, g.breakoutLookback);
  if (last.close > low * (1 + near)) return null;
  return levels(symbol, recipe, last, range, avgVolume, (slow - last.close) / range, {
    why:
      `close ${last.close.toFixed(2)} below its ${g.trendFast}-day (${fast.toFixed(2)}) and ` +
      `${g.trendSlow}-day (${slow.toFixed(2)}) averages, near its ${g.breakoutLookback}-day low ` +
      `${low.toFixed(2)}; ATR ${range.toFixed(2)}`,
  });
};

/**
 * Entry range, stop and targets. Risk is measured from the far end of the entry range (the worst fill
 * the alert allows), so the targets keep their reward-to-risk anywhere in the range.
 */
export function levels(
  symbol: string,
  recipe: Recipe,
  last: Bar,
  range: number,
  avgVolume: number,
  score: number,
  text: { why: string },
): Idea {
  const g: Genes = recipe.genes;
  const dir = g.side === "long" ? 1 : -1;
  const open = g.anchor === "open";
  // Open-anchored: drawn from the close, standing in for the open; grading shifts them to the real open.
  const start = open
    ? round(last.close)
    : round((g.side === "long" ? last.high : last.low) + dir * g.entryBufferAtr * range);
  const far = open ? start : round(start + dir * g.entryRangeAtr * range);
  const stop = round(start - dir * g.stopAtr * range);
  const risk = Math.abs(far - stop);
  return {
    recipeId: recipe.id,
    agent: recipe.agent,
    symbol,
    side: g.side,
    basedOn: last.date,
    entryLow: Math.min(start, far),
    entryHigh: Math.max(start, far),
    stop,
    target1: round(far + dir * g.target1R * risk),
    target2: round(far + dir * g.target2R * risk),
    atr: round(range),
    lastClose: last.close,
    avgVolume: Math.round(avgVolume),
    score: Math.round(score * 100) / 100,
    why: open
      ? `${text.why}; enter at the open, stop ${g.stopAtr} ATR, target ${g.target1R * g.stopAtr} ATR`
      : text.why,
    ...(open ? { anchor: "open" as const } : {}),
  };
}

/**
 * Moonshot breakout (long only): the trend breakout above, on a day whose volume ran at least
 * `volumeSurge` times (1.5 by default) the 20 days before it. The crowd is piling in, and the price agrees.
 */
const squeezeBreakout: Setup = (symbol, bars, recipe) => {
  if (recipe.genes.side !== "long") return null;
  const idea = trendExtreme(symbol, bars, recipe);
  const last = bars[bars.length - 1];
  const before = sma(
    bars.slice(0, -1).map((b) => b.volume),
    20,
  );
  if (!idea || !last || before === null || before <= 0) return null;
  const surge = last.volume / before;
  if (surge < (recipe.genes.volumeSurge ?? 1.5)) return null;
  return {
    ...idea,
    score: Math.round((idea.score + surge) * 100) / 100,
    why: `${idea.why}; volume ${surge.toFixed(1)}x its 20-day average`,
  };
};

/** The setup library. A recipe names its setup here; part 2's classic setups join this list. */
export const SETUPS: Readonly<Record<string, Setup>> = {
  "trend-extreme": trendExtreme,
  "squeeze-breakout": squeezeBreakout,
};

export function runSetup(symbol: string, bars: readonly Bar[], recipe: Recipe): Idea | null {
  const setup = SETUPS[recipe.genes.setup];
  if (!setup) throw new Error(`recipe ${recipe.id} names an unknown setup "${recipe.genes.setup}"`);
  return setup(symbol, bars, recipe);
}
