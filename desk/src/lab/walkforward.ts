import type { Ledger } from "../core/db.ts";
import { fmtPct, fmtR, table } from "../core/report.ts";
import type { Bar, DeskConfig, Outcome, Recipe } from "../core/types.ts";
import type { DailyBarsProvider } from "../data/provider.ts";
import { gradeDay } from "../engine/grade.ts";
import { atr } from "../engine/indicators.ts";
import { levels } from "../engine/setups.ts";
import { loadSeries, type ReplayTrade, replay, shiftDays } from "./backtest.ts";
import { summarize } from "./stats.ts";

/**
 * Walk-forward testing: pick the best recipe on a training window, then grade it only on the months
 * after, which it never saw. Roll forward and repeat. The out-of-sample trades are the honest record;
 * the training scores are how much a backtest flatters.
 *
 * Then the random-entry baseline: the same days, the same side, the same stop and target geometry, on
 * a random stock from the watch list. If random entries do as well, the setup adds nothing.
 */

export interface Fold {
  trainFrom: string;
  trainTo: string;
  testFrom: string;
  testTo: string;
  /** The recipe picked on the training window, or null when none had enough trades. */
  picked: Recipe | null;
  trainAvgR: number | null;
  trainTrades: number;
  trades: ReplayTrade[];
}

export interface WalkForwardOptions {
  from: string;
  to: string;
  trainMonths: number;
  testMonths: number;
  /** Fewest training trades a recipe needs to be picked. */
  minTrades: number;
}

export function addMonths(date: string, months: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCMonth(d.getUTCMonth() + months);
  return d.toISOString().slice(0, 10);
}

/** Pure: rolls through the window and returns each fold. */
export function walkForward(
  recipes: readonly Recipe[],
  series: ReadonlyMap<string, readonly Bar[]>,
  config: DeskConfig,
  opts: WalkForwardOptions,
  regimeBars: readonly Bar[] | null = null,
): Fold[] {
  const folds: Fold[] = [];
  for (let start = opts.from; ; start = addMonths(start, opts.testMonths)) {
    const testFrom = addMonths(start, opts.trainMonths);
    if (testFrom > opts.to) break;
    const trainTo = shiftDays(testFrom, -1);
    const nextTest = shiftDays(addMonths(testFrom, opts.testMonths), -1);
    const testTo = [nextTest, opts.to].sort()[0] as string; // ISO dates: the earlier one

    let picked: Recipe | null = null;
    let best: { avgR: number; trades: number } | null = null;
    for (const recipe of recipes) {
      const s = summarize(replay(recipe, series, config, start, trainTo, regimeBars).map((t) => t.worst));
      if (s.filled < opts.minTrades || s.avgR === null) continue;
      if (!best || s.avgR > best.avgR) {
        best = { avgR: s.avgR, trades: s.filled };
        picked = recipe;
      }
    }
    folds.push({
      trainFrom: start,
      trainTo,
      testFrom,
      testTo,
      picked,
      trainAvgR: best?.avgR ?? null,
      trainTrades: best?.trades ?? 0,
      trades: picked ? replay(picked, series, config, testFrom, testTo, regimeBars) : [],
    });
  }
  return folds;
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

export interface Baseline {
  runs: number;
  /** Average R of each random run, over its filled trades. */
  runAvgR: number[];
  medianAvgR: number | null;
  /** Share of random runs that did at least as well as the strategy: near 0 is good, 0.5 is a coin. */
  beatShare: number | null;
}

/**
 * For each real trade, a random stock on the same day with the same recipe's entry, stop and targets
 * drawn from that stock's own prior bar and ATR, graded the same way.
 */
export function randomBaseline(
  trades: readonly ReplayTrade[],
  recipes: ReadonlyMap<string, Recipe>,
  series: ReadonlyMap<string, readonly Bar[]>,
  config: DeskConfig,
  strategyAvgR: number | null,
  runs = 200,
  seed = 1,
): Baseline {
  const rand = seeded(seed);
  const symbols = [...series.keys()];
  const index = new Map<string, Map<string, number>>();
  for (const [symbol, bars] of series) index.set(symbol, new Map(bars.map((b, i) => [b.date, i])));
  const runAvgR: number[] = [];
  for (let run = 0; run < runs; run++) {
    const outcomes: Outcome[] = [];
    for (const t of trades) {
      const recipe = recipes.get(t.proposal.recipeId);
      if (!recipe || symbols.length === 0) continue;
      for (let attempt = 0; attempt < 5; attempt++) {
        const symbol = symbols[Math.floor(rand() * symbols.length)] as string;
        const bars = series.get(symbol) as readonly Bar[];
        const i = index.get(symbol)?.get(t.worst.tradeDate);
        if (i === undefined || i < recipe.genes.atrPeriod + 1) continue;
        const before = bars.slice(0, i);
        const range = atr(before, recipe.genes.atrPeriod);
        const last = before.at(-1);
        if (!range || !last) continue;
        const plan = levels(symbol, recipe, last, range, 0, 0, { why: "random" });
        outcomes.push(
          gradeDay(`random:${run}`, { ...plan, shares: t.shares }, bars[i] as Bar, config.costs, "worst"),
        );
        break;
      }
    }
    const s = summarize(outcomes);
    if (s.avgR !== null) runAvgR.push(s.avgR);
  }
  const sorted = [...runAvgR].sort((a, b) => a - b);
  const medianAvgR = sorted.length ? (sorted[Math.floor(sorted.length / 2)] as number) : null;
  const beatShare =
    strategyAvgR === null || runAvgR.length === 0
      ? null
      : runAvgR.filter((r) => r >= strategyAvgR).length / runAvgR.length;
  return { runs, runAvgR, medianAvgR, beatShare };
}

export interface WalkForwardCommand extends WalkForwardOptions {
  recipes: Recipe[];
  config: DeskConfig;
  provider: DailyBarsProvider;
  ledger: Ledger;
  symbols: string[];
  runs: number;
}

/** Fetches prices, runs the walk-forward and the baseline, prints both, and records the trial. */
export async function walkForwardReport(opts: WalkForwardCommand): Promise<void> {
  const { config, recipes } = opts;
  console.log(
    `Walk-forward from ${opts.from} to ${opts.to}: train ${opts.trainMonths} months, test the next ${opts.testMonths}, ` +
      `on ${opts.symbols.join(", ")}`,
  );
  const { series, regimeBars } = await loadSeries(
    opts.provider,
    opts.symbols,
    recipes,
    config,
    opts.from,
    opts.to,
  );
  const folds = walkForward(recipes, series, config, opts, regimeBars);
  if (folds.length === 0) {
    console.log("The window is shorter than one training period: nothing to test.");
    return;
  }
  table(
    ["Train", "Picked", "Train avg R (trades)", "Test", "Test avg R (trades)"],
    folds.map((f) => {
      const test = summarize(f.trades.map((t) => t.worst));
      return [
        `${f.trainFrom} to ${f.trainTo}`,
        f.picked?.name ?? "none had enough trades",
        f.picked ? `${fmtR(f.trainAvgR)} (${f.trainTrades})` : "-",
        `${f.testFrom} to ${f.testTo}`,
        f.picked ? `${fmtR(test.avgR)} (${test.filled})` : "-",
      ];
    }),
    2,
  );

  const all = folds.flatMap((f) => f.trades);
  const oos = summarize(all.map((t) => t.worst));
  const picked = folds.filter((f) => f.picked);
  const trainAvg = picked.length ? picked.reduce((s, f) => s + (f.trainAvgR ?? 0), 0) / picked.length : null;
  console.log(
    `\nOut of sample: ${oos.filled} trades, average ${fmtR(oos.avgR)}, win rate ${fmtPct(oos.winRate)}, total ${oos.totalR.toFixed(1)}R` +
      `\nThe same picks on the data they were chosen on averaged ${fmtR(trainAvg)}: the gap is how much picking flatters.`,
  );

  const byId = new Map(recipes.map((r) => [r.id, r]));
  const base = randomBaseline(all, byId, series, config, oos.avgR, opts.runs);
  if (base.beatShare === null) {
    console.log("Random-entry baseline: not enough trades to compare.");
  } else {
    console.log(
      `Random-entry baseline (${base.runs} runs, same days, sides and stop/target geometry, random stocks): ` +
        `median ${fmtR(base.medianAvgR)} a trade; ${Math.round(base.beatShare * 100)}% of random runs did as well or better.` +
        `\n${base.beatShare <= 0.05 ? "The setup beat random entries in at least 95% of runs." : "Not distinguishable from random entries yet: no edge shown."}`,
    );
  }
  opts.ledger.addTrial({
    recipeId: "walk-forward",
    genes: JSON.stringify({
      recipes: recipes.map((r) => r.id),
      train: opts.trainMonths,
      test: opts.testMonths,
    }),
    kind: "walk-forward",
    dateFrom: opts.from,
    dateTo: opts.to,
    symbols: opts.symbols.join(","),
    trades: oos.filled,
    avgR: oos.avgR,
    totalR: oos.totalR,
    avgRBest: summarize(all.map((t) => t.best)).avgR,
  });
  console.log(
    "\nRead with care: daily bars, stop first on unclear days, today's watch list (survivorship). Recorded in the trial ledger.",
  );
}
