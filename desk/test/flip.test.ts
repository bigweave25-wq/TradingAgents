import assert from "node:assert/strict";
import { test } from "node:test";
import type { Proposal } from "../src/core/types.ts";
import { flips } from "../src/risk/flip.ts";
import type { Regime } from "../src/risk/regime.ts";
import { type DeskState, rule } from "../src/risk/riskDesk.ts";
import { CONFIG } from "./helpers.ts";

// Long: worst fill 42.10, stop 41.30 (0.80 a share), target 1 at 43.70 (2x).
const P: Proposal = {
  id: "p",
  runId: "r",
  recipeId: "x@1",
  agent: "rico",
  symbol: "XYZ",
  side: "long",
  basedOn: "2024-06-28",
  entryLow: 41.8,
  entryHigh: 42.1,
  stop: 41.3,
  target1: 43.7,
  target2: 44.5,
  atr: 1,
  lastClose: 41.5,
  avgVolume: 3_000_000,
  score: 1,
  why: "",
};
const fresh = (over: Partial<DeskState> = {}): DeskState => ({
  equity: 10_000,
  peakEquity: 10_000,
  pnlToday: 0,
  pnlThisWeek: 0,
  lossesToday: 0,
  alertsToday: 0,
  openTrades: 0,
  symbolsToday: new Set(),
  stoppedToday: new Set(),
  killSwitch: false,
  halted: false,
  ...over,
});

test("an idea every check approves has nothing to flip", () => {
  assert.ok(rule(P, fresh(), CONFIG).approved);
  assert.deepEqual(flips(P, fresh(), CONFIG), []);
});

test("a target too close names the target that would pass", () => {
  const near = { ...P, target1: 43 };
  assert.equal(rule(near, fresh(), CONFIG).approved, false);
  assert.deepEqual(flips(near, fresh(), CONFIG), ["Risk Desk: target 1 at $43.70 instead of $43.00"]);
});

test("time-based vetoes say when, and the overnight limit offers a day trade", () => {
  const state = fresh({
    coolingOff: new Map([["XYZ", "2024-07-03"]]),
    openTrades: CONFIG.risk.maxOpenTrades,
  });
  const lines = flips(P, state, CONFIG, 3);
  assert.ok(lines.some((l) => l.includes("a session after 2024-07-03")));
  assert.ok(lines.some((l) => l.includes("or a day trade instead of a 3-day hold")));
});

test("watch-only and the trend dial are named as what they are", () => {
  assert.match(
    flips(P, fresh({ killSwitch: true }), CONFIG)[0] ?? "",
    /the desk out of watch-only \(the kill switch is on\)/,
  );
  const down: Regime = {
    symbol: "SPY",
    date: "2024-06-28",
    close: 480,
    average: 500,
    days: 200,
    trend: "down",
  };
  const lines = flips(P, fresh({ longsToday: 1 }), CONFIG, 1, down);
  assert.deepEqual(lines, [
    "Hank (trend dial): SPY closing above $510.00 (2% over its 200-day average), or no other long today",
  ]);
  assert.deepEqual(
    flips(P, fresh({ longsToday: 0 }), CONFIG, 1, down),
    [],
    "the first long below the trend is allowed",
  );
});
