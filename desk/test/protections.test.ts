import assert from "node:assert/strict";
import { test } from "node:test";
import { Ledger } from "../src/core/db.ts";
import type { DeskConfig, OutcomeStatus, Proposal } from "../src/core/types.ts";
import { budgetOnly } from "../src/flow/morning.ts";
import { deskState } from "../src/flow/state.ts";
import { deflatedSharpe, normalCdf, normalInv } from "../src/lab/stats.ts";
import { buildDashboard } from "../src/report/dashboard.ts";
import { ivanScore, ivanSection } from "../src/report/ivan.ts";
import { addTradingDays, type PastTrade, protectionsOn } from "../src/risk/protections.ts";
import { deskStop, rule } from "../src/risk/riskDesk.ts";
import { CONFIG, recipe } from "./helpers.ts";

const SETTINGS = { cooldownDays: 3, streakPause: 4 };
const CONF: DeskConfig = { ...CONFIG, protections: SETTINGS };
const R = recipe("champ");

const trade = (
  symbol: string,
  tradeDate: string,
  status: OutcomeStatus,
  pnl: number,
  filled = true,
): PastTrade => ({
  symbol,
  tradeDate,
  status,
  pnl,
  filled,
});

function idea(symbol: string, basedOn: string): Proposal {
  return {
    id: `${basedOn}:${symbol}:${R.id}`,
    runId: "run",
    recipeId: R.id,
    agent: "rico",
    symbol,
    side: "long",
    basedOn,
    entryLow: 100,
    entryHigh: 100.5,
    stop: 99,
    target1: 104,
    target2: 106,
    atr: 2,
    lastClose: 100,
    avgVolume: 5e6,
    score: 1,
    why: "test",
  };
}

/** A graded alert in the ledger, traded on `tradeDate`. */
function graded(
  ledger: Ledger,
  symbol: string,
  basedOn: string,
  tradeDate: string,
  status: OutcomeStatus,
  r: number,
) {
  const p = idea(symbol, basedOn);
  ledger.addProposal(p, 10, "alerted");
  ledger.addAlert({
    id: `alert:${p.id}`,
    proposalId: p.id,
    shares: 10,
    riskDollars: 15,
    outBy: "13:45",
    text: "t",
    createdAt: `${basedOn}T12:00:00Z`,
  });
  ledger.saveOutcome({
    proposalId: p.id,
    order: "worst",
    tradeDate,
    status,
    fill: status === "no_fill" ? null : 100,
    exit: 100,
    r,
    pnl: r * 15,
  });
  return p;
}

test("trading days skip weekends and holidays", () => {
  assert.equal(addTradingDays("2026-12-04", 1), "2026-12-07"); // Friday to Monday
  assert.equal(addTradingDays("2026-12-23", 2), "2026-12-28"); // over Christmas
});

test("a stock that hit its stop sits out the next three sessions", () => {
  const past = [trade("AAA", "2026-12-07", "stop", -15), trade("BBB", "2026-12-07", "target1", 30)];
  assert.equal(protectionsOn(past, "2026-12-08", SETTINGS).coolingOff.get("AAA"), "2026-12-10");
  assert.equal(protectionsOn(past, "2026-12-10", SETTINGS).coolingOff.get("AAA"), "2026-12-10");
  assert.equal(protectionsOn(past, "2026-12-11", SETTINGS).coolingOff.has("AAA"), false);
  assert.equal(protectionsOn(past, "2026-12-08", SETTINGS).coolingOff.has("BBB"), false);
  assert.equal(protectionsOn(past, "2026-12-08", undefined).coolingOff.size, 0);

  const ruling = rule(idea("AAA", "2026-12-08"), deskState(new Ledger(":memory:"), CONF, ""), CONF);
  assert.equal(ruling.approved, true);
  const cooled = rule(
    idea("AAA", "2026-12-08"),
    { ...deskState(new Ledger(":memory:"), CONF, ""), coolingOff: new Map([["AAA", "2026-12-10"]]) },
    CONF,
  );
  assert.equal(cooled.approved, false);
  assert.match(cooled.vetoes.join(";"), /cooling off through 2026-12-10/);
});

test("four losing alerts in a row pause the next session, and no-fills don't count", () => {
  const losses = ["2026-12-03", "2026-12-04", "2026-12-07", "2026-12-08"].map((d, i) =>
    trade(`L${i}`, d, "stop", -15),
  );
  const paused = protectionsOn(
    [...losses, trade("N", "2026-12-08", "no_fill", 0, false)],
    "2026-12-09",
    SETTINGS,
  );
  assert.match(paused.pause ?? "", /4 losing alerts in a row \(the last on 2026-12-08\)/);
  assert.equal(protectionsOn(losses, "2026-12-10", SETTINGS).pause, null, "the pause lasts one session");
  assert.equal(protectionsOn(losses.slice(1), "2026-12-09", SETTINGS).pause, null, "three is not a streak");
  const broken = [...losses.slice(0, 2), trade("W", "2026-12-07", "target1", 30), ...losses.slice(2)];
  assert.equal(protectionsOn(broken, "2026-12-09", SETTINGS).pause, null, "a win breaks the streak");
  assert.equal(protectionsOn(losses, "2026-12-09", { ...SETTINGS, streakPause: 0 }).pause, null);
});

test("the ledger feeds both protections, and the paused desk is not a budget-only stop", () => {
  const ledger = new Ledger(":memory:");
  const days = [
    ["2026-12-02", "2026-12-03"],
    ["2026-12-03", "2026-12-04"],
    ["2026-12-04", "2026-12-07"],
    ["2026-12-07", "2026-12-08"],
  ];
  for (const [i, [basedOn, tradeDate]] of days.entries())
    graded(ledger, `S${i}`, basedOn as string, tradeDate as string, "stop", -1);
  const state = deskState(ledger, CONF, "2026-12-09", new Date("2026-12-09T14:00:00Z"));
  assert.equal(state.coolingOff?.get("S3"), "2026-12-11");
  assert.equal(state.coolingOff?.has("S0"), false, "S0's cooldown ended on 2026-12-08");
  assert.match(deskStop(state, CONF) ?? "", /losing alerts in a row/);
  // With the budget also spent, the pause still blocks the high-conviction extra.
  const ruling = rule(idea("NEW", "2026-12-08"), { ...state, alertsToday: CONF.risk.maxAlertsPerDay }, CONF);
  assert.equal(ruling.approved, false);
  assert.equal(budgetOnly(ruling), false);
  // Without the protections setting, nothing changes.
  const plain = deskState(ledger, CONFIG, "2026-12-09", new Date("2026-12-09T14:00:00Z"));
  assert.equal(plain.pause, null);
  assert.equal(plain.coolingOff?.size, 0);
});

test("Ivan's calls are scored by verdict, and the dashboard shows only counts", () => {
  const ledger = new Ledger(":memory:");
  const a = graded(ledger, "AAA", "2026-12-01", "2026-12-02", "target1", 2);
  const b = graded(ledger, "BBB", "2026-12-01", "2026-12-02", "stop", -1);
  const c = graded(ledger, "CCC", "2026-12-02", "2026-12-03", "stop", -1);
  graded(ledger, "DDD", "2026-12-02", "2026-12-03", "no_fill", 0);
  const said = (p: Proposal, word: string) =>
    ledger.addVerdict({
      proposalId: p.id,
      by: "ivan",
      kind: "comment",
      reason: `${word}: secret reasoning text`,
    });
  said(a, "ok");
  said(b, "veto");
  said(c, "veto");
  const rows = ivanScore(ledger.graded(), ledger.verdictsBy("ivan"));
  assert.deepEqual(
    rows.map((r) => [r.verdict, r.trades, r.avgR]),
    [
      ["ok", 1, 2],
      ["caution", 0, null],
      ["veto", 2, -1],
    ],
  );
  assert.match(ivanSection(rows), /Would skip it<\/td><td class="num">2/);
  const html = buildDashboard(ledger, CONFIG, null, new Date("2026-12-04T00:00:00Z"));
  assert.match(html, /Ivan's calls, scored/);
  assert.doesNotMatch(html, /secret reasoning text/);
  assert.doesNotMatch(html, /dentist|passed|paper traded/i);
});

test("normal distribution helpers match known values", () => {
  assert.ok(Math.abs(normalCdf(1.96) - 0.975) < 1e-4);
  assert.ok(Math.abs(normalCdf(-1) - 0.158655) < 1e-5);
  assert.ok(Math.abs(normalInv(0.975) - 1.959964) < 1e-5);
  assert.ok(Math.abs(normalInv(0.01) + 2.326348) < 1e-5);
  assert.ok(Math.abs(normalCdf(normalInv(0.3)) - 0.3) < 1e-6);
});

test("the deflated Sharpe ratio falls as more variants are tried", () => {
  const rs = Array.from({ length: 60 }, (_, i) => (i % 3 === 0 ? -1 : 0.8));
  const one = deflatedSharpe(rs, 1);
  const many = deflatedSharpe(rs, 200);
  assert.ok(one && many);
  assert.equal(one.luckBar, 0);
  assert.ok(many.luckBar > 0);
  assert.ok(many.probability < one.probability);
  assert.ok(one.probability > 0.9, `one try: ${one.probability}`);
  assert.equal(deflatedSharpe(rs.slice(0, 9), 1), null, "too few trades");
  assert.equal(deflatedSharpe(Array(20).fill(1), 1), null, "no spread");
  // A coin flip with no edge stays near even odds even with one try.
  const flat = deflatedSharpe(
    Array.from({ length: 100 }, (_, i) => (i % 2 ? 1 : -1)),
    1,
  );
  assert.ok(flat && Math.abs(flat.probability - 0.5) < 0.01);
});
