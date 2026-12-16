import type { Bar, Recipe } from "../core/types.ts";
import { customSetup } from "./customRule.ts";
import { atr, highestHigh, lowestLow, sma } from "./indicators.ts";
import { type Idea, levels, type Setup } from "./levels.ts";
import { LIBRARY_SETUPS, teamSetup } from "./library.ts";

export { type Idea, levels, type Setup };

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
  // A crypto pair trades in any size at any price: the share floors don't apply (as in library.ts).
  // Real daily volumes are in coins (about 6 BTC or 40 ETH a day on Alpaca), far under a share floor.
  // The crypto scan checks a floor in dollars instead (flow/crypto.ts cryptoSetup).
  if (!symbol.includes("/") && (last.close < g.minPrice || avgVolume < g.minAvgVolume)) return null;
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

/** The setup library. A recipe names its setup here; the strategy library (library.ts) adds the rest. */
export const SETUPS: Readonly<Record<string, Setup>> = {
  "trend-extreme": trendExtreme,
  "squeeze-breakout": squeezeBreakout,
  ...LIBRARY_SETUPS,
  team: (symbol, bars, recipe) => teamSetup(symbol, bars, recipe, SETUPS),
  custom: customSetup,
};

export function runSetup(symbol: string, bars: readonly Bar[], recipe: Recipe): Idea | null {
  const setup = SETUPS[recipe.genes.setup];
  if (!setup) throw new Error(`recipe ${recipe.id} names an unknown setup "${recipe.genes.setup}"`);
  return setup(symbol, bars, recipe);
}
