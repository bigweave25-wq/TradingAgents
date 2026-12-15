import assert from "node:assert/strict";
import { test } from "node:test";
import type { Proposal } from "../src/core/types.ts";
import { freshState } from "../src/lab/backtest.ts";
import { compareDials, DIAL_TEST } from "../src/lab/dialTest.ts";
import { threeStepSeries, trendSeries } from "../src/risk/regime.ts";
import { rule } from "../src/risk/riskDesk.ts";
import { CONFIG, recipe, series } from "./helpers.ts";

const MOOD = { ...CONFIG, regime: { symbol: "SPY", days: 50 } };
const { regime: _unused, ...NO_MOOD } = MOOD;

// Rises for 120 days, then slips just under its 50-day average without falling 2% under it.
const spy = series(200, (i) => (i < 120 ? 100 + i * 0.5 : 160 - (i - 120) * 0.12));

test("caution shows while the two-step dial hasn't turned but SPY is under its average", () => {
  const two = trendSeries(spy, 50);
  const three = threeStepSeries(spy, 50);
  assert.equal(three.size, two.size);
  const dates = [...three.keys()];
  assert.equal(three.get(dates[10] as string), "up");
  const cautious = dates.filter((d) => three.get(d) === "caution");
  assert.ok(cautious.length > 0, "some caution days");
  for (const d of cautious) assert.equal(two.get(d), "up", "caution here comes from a dipping uptrend");
  for (const d of dates) if (three.get(d) !== "caution") assert.equal(three.get(d), two.get(d));
});

test("caution sizes longs down like a downtrend, and leaves shorts alone", () => {
  const p: Proposal = {
    id: "x",
    runId: "r",
    recipeId: "rec",
    agent: "rico",
    atr: 2,
    lastClose: 100,
    avgVolume: 1e7,
    why: "test",
    symbol: "ABC",
    side: "long",
    basedOn: "2024-06-01",
    entryLow: 99,
    entryHigh: 100,
    stop: 95,
    target1: 110,
    target2: 120,
    score: 1,
  };
  const state = freshState(CONFIG);
  const full = rule(p, state, CONFIG, 1).shares;
  const cautious = rule(p, { ...state, trend: "caution" }, CONFIG, 1).shares;
  assert.ok(full > 1 && cautious < full, `${cautious} < ${full}`);
  const s: Proposal = { ...p, side: "short", stop: 105, target1: 90, target2: 80 };
  const short = rule(s, { ...state, trend: "caution" }, CONFIG, 1);
  const shortUp = rule(s, state, CONFIG, 1);
  assert.equal(short.shares, shortUp.shares);
});

test("the dial test keeps the two-step dial without enough trades", () => {
  const stock = series(200, (i) => 50 + Math.sin(i / 3) * 2);
  const v = compareDials([recipe("long")], new Map([["ABC", stock]]), MOOD, "2024-03-01", undefined, spy);
  assert.equal(v.threeWins, false);
  assert.ok(v.trades < DIAL_TEST.minTrades ? v.why.includes("trades") : v.why.length > 0);
});

test("the dial test needs trend data", () => {
  const v = compareDials([recipe("long")], new Map(), NO_MOOD, "2024-03-01", undefined, null);
  assert.equal(v.threeWins, false);
  assert.ok(v.why.includes("no trend data"));
});
