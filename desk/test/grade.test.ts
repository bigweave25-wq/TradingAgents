import assert from "node:assert/strict";
import { test } from "node:test";
import { type GradePlan, gradeDay } from "../src/engine/grade.ts";
import { bar } from "./helpers.ts";

const NO_COST = { slippageBps: 0, commissionPerShare: 0 };
// Long: enter 100 to 100.5, stop 98.5 (risk 2 from the far end), targets 104.5 (2R) and 106.5 (3R).
const LONG: GradePlan = {
  side: "long",
  entryLow: 100,
  entryHigh: 100.5,
  stop: 98.5,
  target1: 104.5,
  target2: 106.5,
  shares: 10,
};
const SHORT: GradePlan = {
  side: "short",
  entryLow: 99.5,
  entryHigh: 100,
  stop: 101.5,
  target1: 95.5,
  target2: 93.5,
  shares: 10,
};
const g = (plan: GradePlan, b: ReturnType<typeof bar>, order: "worst" | "best" = "worst") =>
  gradeDay("p", plan, b, NO_COST, order);

test("no fill, expired, and a fill at the open inside the range", () => {
  assert.equal(g(LONG, bar("d", 99, 99.9, 98, 99)).status, "no_fill");
  assert.equal(g(LONG, bar("d", 101, 107, 100, 106)).status, "expired");
  const inRange = g(LONG, bar("d", 100.3, 101, 99, 100.8));
  assert.equal(inRange.fill, 100.3);
  assert.equal(inRange.status, "close");
});

test("both targets, the first target then the close, and the stop", () => {
  const both = g(LONG, bar("d", 99.5, 107, 99.4, 106));
  assert.equal(both.status, "target2");
  assert.equal(both.exit, 105.5); // half at 104.5, half at 106.5
  assert.equal(both.r, 2.75); // (105.5 - 100) / 2
  assert.equal(both.pnl, 55);
  const one = g(LONG, bar("d", 99.5, 105, 99.4, 103));
  assert.equal(one.status, "target1");
  assert.equal(one.exit, 103.75);
  const stopped = g(LONG, bar("d", 99.5, 101, 98, 98.2));
  assert.equal(stopped.status, "stop");
  assert.equal(stopped.r, -0.75); // entered at 100, risk measured from 100.5
});

test("worst and best bracket a day that touched both the stop and a target", () => {
  const wild = bar("d", 99.5, 107, 98, 105);
  assert.equal(g(LONG, wild, "worst").status, "stop");
  assert.equal(g(LONG, wild, "best").status, "target2");
  // Dipped through the stop before the entry could have filled, then closed above it.
  const dip = bar("d", 99.5, 101, 98, 100.8);
  assert.equal(g(LONG, dip, "worst").status, "stop");
  assert.equal(g(LONG, dip, "best").status, "close");
});

test("shorts mirror longs", () => {
  assert.equal(g(SHORT, bar("d", 100.5, 100.6, 93, 94)).status, "target2");
  assert.equal(g(SHORT, bar("d", 100.5, 102, 99.8, 101.8)).status, "stop");
  assert.equal(g(SHORT, bar("d", 99, 99.2, 92, 93)).status, "expired");
});

test("slippage and commissions lower the result", () => {
  const free = g(LONG, bar("d", 99.5, 102, 99.4, 101.5));
  const costly = gradeDay("p", LONG, bar("d", 99.5, 102, 99.4, 101.5), {
    slippageBps: 10,
    commissionPerShare: 0.01,
  });
  assert.ok(costly.r < free.r);
  assert.ok(costly.pnl < free.pnl);
});

// Open-anchored (the briefing routine's rule): drawn from a 100 close with ATR 2, so stop 98 and target 104.
const OPEN_LONG: GradePlan = {
  side: "long",
  entryLow: 100,
  entryHigh: 100,
  stop: 98,
  target1: 104,
  target2: 104,
  shares: 10,
  anchor: "open",
};

test("an open-anchored plan fills at any open and moves its levels with it", () => {
  // Gaps up to 103: enters at 103, stop 101, target 107. A range plan would have expired.
  const up = g(OPEN_LONG, bar("d", 103, 107.5, 102, 106));
  assert.equal(up.fill, 103);
  assert.equal(up.status, "target2");
  assert.equal(up.r, 2);
  // Gaps down to 97: enters at 97, stop 95. The 96 low is above it, so it holds to the close.
  const down = g(OPEN_LONG, bar("d", 97, 98, 96, 97.5));
  assert.equal(down.fill, 97);
  assert.equal(down.status, "close");
  assert.equal(down.r, 0.25);
  // Opens at 100 and trades to 97.9: out at the 98 stop for -1R.
  assert.equal(g(OPEN_LONG, bar("d", 100, 101, 97.9, 99)).r, -1);
});

test("a target only fills when price trades through it, not when it just touches", () => {
  const plan = {
    side: "long" as const,
    entryLow: 100,
    entryHigh: 101,
    stop: 98,
    target1: 104,
    target2: 106,
    shares: 10,
  };
  const costs = { slippageBps: 0, commissionPerShare: 0 };
  const bar = (high: number) => ({ date: "2024-07-02", open: 100.5, high, low: 99.5, close: 103, volume: 1 });
  assert.equal(gradeDay("p", plan, bar(104), costs).status, "close");
  assert.equal(gradeDay("p", plan, bar(104.01), costs).status, "target1");
  assert.equal(gradeDay("p", plan, bar(106.01), costs).status, "target2");
});
