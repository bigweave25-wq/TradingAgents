import assert from "node:assert/strict";
import { test } from "node:test";
import type { Bar } from "../src/core/types.ts";
import { gradeHold } from "../src/engine/grade.ts";
import { atr } from "../src/engine/indicators.ts";
import { levels } from "../src/engine/setups.ts";
import { replay } from "../src/lab/backtest.ts";
import { summarize } from "../src/lab/stats.ts";
import { addMonths, randomBaseline, seeded, walkForward } from "../src/lab/walkforward.ts";
import { CONFIG, recipe, series } from "./helpers.ts";

/** Two years of steady uptrends with a daily wiggle, so the long breakout fires often. */
function market(): Map<string, Bar[]> {
  const wave = (base: number, slope: number) => (i: number) => base + i * slope + Math.sin(i / 3) * 2;
  return new Map([
    ["UP1", series(520, wave(50, 0.2), "2022-01-03")],
    ["UP2", series(520, wave(80, 0.25), "2022-01-03")],
    ["UP3", series(520, wave(30, 0.1), "2022-01-03")],
  ]);
}

test("walk-forward picks on each training window and grades only the months after it", () => {
  const recipes = [recipe("long"), recipe("long-tight", { stopAtr: 0.5 }, "challenger")];
  const data = market();
  const folds = walkForward(recipes, data, CONFIG, {
    from: "2022-06-01",
    to: "2023-12-29",
    trainMonths: 6,
    testMonths: 3,
    minTrades: 1,
  });
  assert.ok(folds.length >= 4, `got ${folds.length} folds`);
  for (const f of folds) {
    assert.equal(addMonths(f.trainFrom, 6), f.testFrom);
    assert.ok(f.trainTo < f.testFrom);
    for (const t of f.trades) {
      assert.ok(
        t.worst.tradeDate >= f.testFrom && t.worst.tradeDate <= f.testTo,
        "a test trade outside its window",
      );
    }
  }
  // Folds step by the test window, and each test window starts where the last one ended.
  for (let i = 1; i < folds.length; i++)
    assert.equal(folds[i]?.trainFrom, addMonths(folds[i - 1]?.trainFrom ?? "", 3));
  const nobody = walkForward(recipes, data, CONFIG, {
    from: "2022-06-01",
    to: "2023-12-29",
    trainMonths: 6,
    testMonths: 3,
    minTrades: 10_000,
  });
  assert.ok(nobody.every((f) => f.picked === null && f.trades.length === 0));
});

test("the random-entry baseline is repeatable for a seed and says how often chance did as well", () => {
  const long = recipe("long");
  const data = market();
  const trades = replay(long, data, CONFIG, "2023-01-01", "2023-12-29");
  assert.ok(trades.length > 10);
  const ids = new Map([[long.id, long]]);
  const a = randomBaseline(trades, ids, data, CONFIG, 0, 30, 7);
  const b = randomBaseline(trades, ids, data, CONFIG, 0, 30, 7);
  assert.deepEqual(a.runAvgR, b.runAvgR, "same seed, same runs");
  assert.equal(a.runAvgR.length, 30);
  assert.ok(a.beatShare !== null && a.beatShare >= 0 && a.beatShare <= 1);
  assert.equal(
    randomBaseline(trades, ids, data, CONFIG, -1e9, 10).beatShare,
    1,
    "anything beats a terrible strategy",
  );
  assert.equal(randomBaseline([], ids, data, CONFIG, 0.5, 10).beatShare, null);
  const r = seeded(3);
  const draws = Array.from({ length: 1000 }, r);
  assert.ok(draws.every((x) => x >= 0 && x < 1));
});

test("random entries are held as many sessions as the strategy, from the same entry day", () => {
  const swing = recipe("swing", { holdDays: 3 });
  const bars = market().get("UP2") as Bar[];
  const one = new Map([["UP2", bars]]);
  const trades = replay(swing, one, CONFIG, "2023-01-01", "2023-12-29");
  assert.ok(trades.length > 5);
  assert.ok(
    trades.some(
      (t) => t.worst.tradeDate > (bars[bars.findIndex((b) => b.date === t.proposal.basedOn) + 1]?.date ?? ""),
    ),
    "some trades ended after their entry day",
  );
  // With one stock to draw from, chance has no choice: its result can be worked out by hand.
  const byHand = trades.map((t) => {
    const i = bars.findIndex((b) => b.date === t.proposal.basedOn) + 1;
    const before = bars.slice(0, i);
    const range = atr(before, swing.genes.atrPeriod) as number;
    const plan = levels("UP2", swing, before.at(-1) as Bar, range, 0, 0, { why: "random" });
    return gradeHold("x", { ...plan, shares: t.shares }, bars.slice(i, i + 3), CONFIG.costs, "worst", 3);
  });
  const base = randomBaseline(trades, new Map([[swing.id, swing]]), one, CONFIG, 0, 2);
  assert.deepEqual(base.runAvgR, [summarize(byHand).avgR, summarize(byHand).avgR]);
});

test("replay applies the trend dial as the live desk does: in a downtrend, one long a day at half size", () => {
  const long = recipe("long");
  const data = market();
  const falling = series(520, (i) => 600 - i, "2022-01-03");
  const config = { ...CONFIG, regime: { symbol: "SPY", days: 50 } };
  const free = replay(long, data, config, "2023-01-01", "2023-12-29");
  assert.ok(free.length > 0, "no regime bars: rule off");
  const dialed = replay(long, data, config, "2023-01-01", "2023-12-29", falling);
  assert.ok(dialed.length > 0 && dialed.length <= free.length);
  const perDay = new Map<string, number>();
  for (const t of dialed) perDay.set(t.proposal.basedOn, (perDay.get(t.proposal.basedOn) ?? 0) + 1);
  assert.ok(
    [...perDay.values()].every((n) => n === 1),
    "one long a day",
  );
  const freeBy = new Map(free.map((t) => [t.proposal.id, t.shares]));
  for (const t of dialed) assert.ok(t.shares <= Math.ceil((freeBy.get(t.proposal.id) ?? 0) / 2), "half size");
});

test("no look-ahead: cutting off every day after a date changes nothing up to that date", () => {
  const long = recipe("long");
  const data = market();
  const cut = "2023-06-30";
  const truncated = new Map([...data].map(([s, bars]) => [s, bars.filter((b) => b.date <= cut)]));
  const regime = [...data.values()][0] ?? [];
  const config = { ...CONFIG, regime: { symbol: "SPY", days: 50 } };
  const full = replay(long, data, config, "2023-01-01", cut, regime);
  const cutOff = replay(
    long,
    truncated,
    config,
    "2023-01-01",
    cut,
    regime.filter((b) => b.date <= cut),
  );
  assert.ok(full.length > 5);
  assert.deepEqual(cutOff, full, "the same ideas, levels, sizes and grades without the future bars");
});
