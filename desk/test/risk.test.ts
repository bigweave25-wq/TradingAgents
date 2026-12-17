import assert from "node:assert/strict";
import { test } from "node:test";
import type { Proposal } from "../src/core/types.ts";
import { type DeskState, deskStop, rule, stopTooTight } from "../src/risk/riskDesk.ts";
import { CONFIG } from "./helpers.ts";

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

test("sizes to 0.5% of the account at the stop, from the worst fill in the range", () => {
  const r = rule(P, fresh(), CONFIG);
  assert.ok(r.approved, r.vetoes.join("; "));
  // $50 risk / $0.80 a share (42.10 - 41.30) = 62 shares, as in the blueprint's example alert, but 62
  // shares of a $42 stock is $2,604, over the 25% cap ($2,500): the cap wins, at 59 shares.
  assert.equal(r.shares, 59);
  assert.equal(r.riskDollars, 47.2);
  // With a wider stop the risk limit binds instead: $50 / $1.60 = 31 shares ($1,305).
  const wide = rule({ ...P, stop: 40.5, target1: 45.3, target2: 46.9 }, fresh(), CONFIG);
  assert.equal(wide.shares, 31);
});

test("caps one stock at 25% of the account", () => {
  const r = rule(
    { ...P, entryLow: 99.9, entryHigh: 100, stop: 99.8, target1: 101, target2: 102 },
    fresh(),
    CONFIG,
  );
  assert.equal(r.shares, 25); // $2,500 / $100, not $50 / $0.20 = 250
});

test("vetoes cheap, thin, low-reward and repeat ideas", () => {
  const reasons = (p: Partial<Proposal>, s: Partial<DeskState> = {}) =>
    rule({ ...P, ...p }, fresh(s), CONFIG).vetoes.join("; ");
  assert.match(reasons({ lastClose: 4 }), /under \$5/);
  assert.match(reasons({ avgVolume: 500_000 }), /average volume/);
  assert.match(reasons({ target1: 42.9 }), /target 1 is 1\.00x the risk/);
  assert.match(reasons({ stop: 42.5 }), /no valid stop/);
  assert.match(reasons({}, { symbolsToday: new Set(["XYZ"]) }), /already has an alert today/);
  assert.match(reasons({}, { stoppedToday: new Set(["XYZ"]) }), /no re-entry/);
});

test("the short side mirrors the long side", () => {
  const short: Proposal = {
    ...P,
    side: "short",
    entryLow: 41.9,
    entryHigh: 42.2,
    stop: 42.7,
    target1: 40.3,
    target2: 39.5,
  };
  const r = rule(short, fresh(), CONFIG);
  assert.ok(r.approved, r.vetoes.join("; "));
  assert.equal(r.shares, 59); // capped at $2,500 / $41.90, as for the long
});

test("with shorts switched off, every short is turned down and longs still pass", () => {
  const short: Proposal = { ...P, side: "short", entryLow: 41.9, entryHigh: 42.2, stop: 42.7, target1: 40.3 };
  const off = { ...CONFIG, shorts: { enabled: false, minAccount: 5000 } };
  const r = rule(short, fresh(), off);
  assert.equal(r.approved, false);
  assert.ok(r.vetoes.includes("shorts are off until the real account holds $5,000"), r.vetoes.join("; "));
  assert.ok(rule(P, fresh(), off).approved);
  assert.ok(rule(short, fresh(), { ...CONFIG, shorts: { enabled: true } }).approved);
});

test("watch-only rules stop the whole desk", () => {
  const stop = (s: Partial<DeskState>) => deskStop(fresh(s), CONFIG);
  assert.equal(stop({}), null);
  assert.match(stop({ killSwitch: true }) ?? "", /kill switch/);
  assert.match(stop({ halted: true }) ?? "", /resume/);
  assert.match(stop({ equity: 9_100, peakEquity: 10_000 }) ?? "", /below its high/);
  assert.match(stop({ pnlToday: -150 }) ?? "", /daily stop/);
  assert.match(stop({ pnlThisWeek: -300 }) ?? "", /weekly stop/);
  assert.match(stop({ lossesToday: 2 }) ?? "", /losing trades/);
  assert.match(stop({ alertsToday: 3 }) ?? "", /budget of 3 alerts/);
  assert.equal(stop({ pnlToday: -149 }), null);
  const r = rule(P, fresh({ killSwitch: true }), CONFIG);
  assert.equal(r.approved, false);
  assert.ok(r.shares > 0, "still sized, so the skipped idea can be graded");
});

test("no margin: a trade gets only the cash open positions leave, and none once it's gone", () => {
  const full = rule(P, fresh(), CONFIG);
  const tight = rule(P, fresh({ capitalInUse: 10_000 - 20 * 42.1 }), CONFIG);
  assert.ok(tight.approved);
  assert.equal(tight.shares, 20);
  assert.ok(tight.shares < full.shares);
  const none = rule(P, fresh({ capitalInUse: 10_000 }), CONFIG);
  assert.equal(none.approved, false);
  assert.match(none.vetoes.join(";"), /no cash left/);
});

test("a multi-day idea waits while the overnight limit is full; a day trade doesn't", () => {
  const max = CONFIG.risk.maxOpenTrades;
  const swing = rule(P, fresh({ openTrades: max }), CONFIG, 3);
  assert.equal(swing.approved, false);
  assert.match(swing.vetoes.join(";"), /already held overnight/);
  assert.ok(rule(P, fresh({ openTrades: max }), CONFIG, 1).approved);
  assert.ok(rule(P, fresh({ openTrades: max - 1 }), CONFIG, 3).approved);
});

test("a stop only cents from the entry is refused: the cost would eat the risk (cash-like funds)", () => {
  // SHV-like: $110.18 with a 3 cent stop is 0.03% away.
  const fund = {
    ...P,
    symbol: "SHV",
    entryLow: 110.17,
    entryHigh: 110.18,
    stop: 110.15,
    target1: 110.24,
    target2: 110.27,
    lastClose: 110.18,
  };
  const r = rule(fund, fresh(), CONFIG);
  assert.ok(!r.approved);
  assert.match(r.vetoes.join("; "), /stop is only 0\.03% from the entry, under 0\.3%/);
  assert.equal(stopTooTight(42.1, 41.3), null, "a 1.9% stop is fine");
  assert.equal(stopTooTight(42.1, 41.3, 2.5) === null, false, "the floor can be set higher");
  assert.equal(stopTooTight(0, 1), null, "no price, no opinion");
});
