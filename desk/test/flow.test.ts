import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { INTRADAY_SUFFIX } from "../src/core/buckets.ts";
import { nextTradingDay } from "../src/core/calendar.ts";
import { Ledger } from "../src/core/db.ts";
import type { Bar } from "../src/core/types.ts";
import { morningScan } from "../src/flow/morning.ts";
import { review } from "../src/flow/review.ts";
import { deskState, resumeDesk } from "../src/flow/state.ts";
import { replay } from "../src/lab/backtest.ts";
import { CONFIG as BASE, bar, fakeProvider, recipe, series } from "./helpers.ts";

// Each fixture stock follows its trend with its own small, made-up wiggle, so the stocks do not move as one
// and the duplicate-fund filter (linked.test.ts) keeps them all; the linked-trade check has its own tests.
// These tests are about the daily alert budget of 3: room for 3 open day trades, so the day-trade cap
// (its own test in linked.test.ts) doesn't hide it.
const CONFIG = { ...BASE, risk: { ...BASE.risk, maxCorrelation: 2, maxOpenDayTrades: 3 } };

const LONG = recipe("long");
const SHORT = recipe("short", { side: "short" });
const CHALLENGER = recipe("long-tight", { stopAtr: 0.5 }, "challenger");
const RECIPES = [LONG, SHORT, CHALLENGER];
const NOW = new Date("2024-07-15T12:00:00Z");

function market(): Map<string, Bar[]> {
  return new Map([
    ["UP1", series(80, (i) => (50 + i * 0.5) * (1 + 0.005 * Math.sin(i * 0.5 + 0.0)))],
    ["UP2", series(80, (i) => (60 + i * 0.55) * (1 + 0.005 * Math.sin(i * 0.87 + 1.1)))],
    ["UP3", series(80, (i) => (70 + i * 0.6) * (1 + 0.005 * Math.sin(i * 1.24 + 2.2)))],
    ["UP4", series(80, (i) => (80 + i * 0.65) * (1 + 0.005 * Math.sin(i * 1.61 + 3.3)))],
    ["DOWN", series(80, (i) => (120 - i * 0.5) * (1 + 0.005 * Math.sin(i * 1.98 + 4.4)))],
    ["FLAT", series(80, () => 40)],
  ]);
}

function withDesk(fn: (ledger: Ledger, dir: string) => Promise<void>): () => Promise<void> {
  return async () => {
    const dir = mkdtempSync(join(tmpdir(), "desk-"));
    const ledger = new Ledger(":memory:");
    try {
      await fn(ledger, dir);
    } finally {
      ledger.close();
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

const scan = (ledger: Ledger, data: Map<string, Bar[]>, dir: string) =>
  morningScan({
    ledger,
    config: CONFIG,
    recipes: RECIPES,
    provider: fakeProvider(data),
    alertsDir: dir,
    now: NOW,
  });

test(
  "the morning scan alerts within the budget and logs every idea",
  withDesk(async (ledger, dir) => {
    const result = await scan(ledger, market(), dir);
    assert.equal(result.alerts.length, 3, "the daily budget of 3 alerts");
    assert.equal(result.vetoed.length, 2, "5 champion ideas: 4 longs and 1 short");
    assert.ok(result.vetoed.every((v) => v.reasons.some((r) => /budget/.test(r))));
    assert.equal(result.shadow, 4, "the challenger's ideas are logged in shadow");
    const text = result.alerts[0]?.text ?? "";
    for (const line of [
      "DAY TRADE (paper)",
      "BUY ",
      "STOP:",
      "TARGET:",
      "OUT BY: 1:45 PM MT",
      "SIZE:",
      "CONFIDENCE: Unproven",
      "WHY:",
      "NOT YET CHECKED:",
      "the desk places no order",
    ]) {
      assert.ok(text.includes(line), `alert lacks "${line}"`);
    }
    assert.match(readFileSync(result.alertFile ?? "", "utf8"), /Turned down by the Risk Desk/);

    const again = await scan(ledger, market(), dir);
    assert.equal(again.alerts.length, 0, "a second scan of the same session sends nothing new");
    assert.equal(again.repeats, 9);
  }),
);

test(
  "the kill switch makes the desk watch-only, and ideas are still logged",
  withDesk(async (ledger, dir) => {
    ledger.setState("kill_switch", "on");
    const result = await scan(ledger, market(), dir);
    assert.equal(result.alerts.length, 0);
    assert.match(result.watchOnly ?? "", /kill switch/);
    assert.equal(result.vetoed.length, 5);
  }),
);

test(
  "the next session grades alerts, vetoed ideas and shadow ideas, and moves the paper account",
  withDesk(async (ledger, dir) => {
    const data = market();
    const first = await scan(ledger, data, dir);
    const session = first.session ?? "";
    // The next session: every long gaps into its range and runs past both targets.
    for (const [symbol, bars] of data) {
      const p = first.alerts.find((a) => a.proposalId.includes(`:${symbol}:`));
      const last = bars.at(-1) as Bar;
      const next = p
        ? bar("2024-04-22", last.close + 1.2, last.close + 30, last.close + 1.1, last.close + 29)
        : bar("2024-04-22", last.close, last.close + 0.1, last.close - 0.1, last.close);
      bars.push(next);
    }
    assert.ok(session < "2024-04-22");
    const result = await review(ledger, CONFIG, fakeProvider(data), NOW);
    assert.equal(result.graded.length, 9);
    const alerted = ledger.graded({ alertedOnly: true });
    assert.equal(alerted.length, 3);
    assert.ok(alerted.every((g) => g.worst.status === "target2"));
    const state = deskState(ledger, CONFIG, "", NOW);
    assert.ok(state.equity > CONFIG.account.size);
  }),
);

test(
  "an 8% fall from the high halts the desk until resumed",
  withDesk(async (ledger, dir) => {
    const data = market();
    const first = await scan(ledger, data, dir);
    // Every alert gaps in and collapses through its stop.
    for (const [, bars] of data) {
      const last = bars.at(-1) as Bar;
      bars.push(bar("2024-04-22", last.close + 1.2, last.close + 1.3, last.close - 60, last.close - 59));
    }
    // Fake a big loss: shrink the account so three stop-outs breach the 8% line.
    const small = { ...CONFIG, account: { size: 1_500 } };
    const result = await review(ledger, small, fakeProvider(data), NOW);
    assert.ok(first.alerts.length > 0);
    assert.equal(result.halted, true);
    assert.equal(ledger.getState("halted"), "on");
    assert.deepEqual(
      ledger.safetyLog().map((e) => [e.source, e.change.replace(/[\d.]+%/, "N%")]),
      [["desk", "drawdown halt on: N% below the high"]],
    );
    // Clearing the flag does not end watch-only while the account is still that far below its high.
    const said = resumeDesk(ledger, "cli", true, small);
    assert.match(
      said,
      /Drawdown halt cleared\. Still watch-only: the paper account is 8% or more below its high\./,
    );
    assert.doesNotMatch(said, /New trade ideas start again/);
  }),
);

test("the replay plans only from earlier bars and keeps to the daily budget", () => {
  const data = new Map([
    ["A", series(140, (i) => 50 + i * 0.5)],
    ["B", series(140, (i) => 60 + i * 0.5)],
    ["C", series(140, (i) => 70 + i * 0.5)],
    ["D", series(140, (i) => 80 + i * 0.5)],
  ]);
  const trades = replay(LONG, data, CONFIG, "2024-04-01");
  assert.ok(trades.length > 0);
  const perDay = new Map<string, number>();
  for (const t of trades) {
    assert.ok(t.proposal.basedOn < t.worst.tradeDate);
    perDay.set(t.worst.tradeDate, (perDay.get(t.worst.tradeDate) ?? 0) + 1);
  }
  assert.ok([...perDay.values()].every((n) => n <= CONFIG.risk.maxAlertsPerDay));
});

test(
  "a same-day idea holds back the morning plan only if it was alerted",
  withDesk(async (ledger, dir) => {
    const top = (await scan(ledger, market(), dir)).alerts[0];
    const plan = ledger.proposal(top?.proposalId ?? "");
    assert.ok(plan);
    const sameDay = {
      ...plan,
      id: `${plan.basedOn}:${plan.symbol}:${plan.recipeId}${INTRADAY_SUFFIX}`,
      recipeId: `${plan.recipeId}${INTRADAY_SUFFIX}`,
    };
    const later = async (alerted: boolean) => {
      const fresh = new Ledger(":memory:");
      try {
        fresh.addProposal(sameDay, 10, alerted ? "alerted" : "shadow");
        if (alerted)
          fresh.addAlert({
            id: "same-day",
            proposalId: sameDay.id,
            shares: 10,
            riskDollars: 50,
            outBy: "13:45",
            text: "",
            createdAt: NOW.toISOString(),
          });
        const result = await scan(fresh, market(), dir);
        return { planned: fresh.proposal(plan.id) !== null, repeats: result.repeats };
      } finally {
        fresh.close();
      }
    };
    assert.deepEqual(await later(false), { planned: true, repeats: 0 }, "logged only: nobody saw it");
    assert.deepEqual(await later(true), { planned: false, repeats: 1 }, "sent already: not twice");
  }),
);

test(
  "a scan that GitHub starts late plans nothing for a session that is nearly over",
  withDesk(async (ledger, dir) => {
    const at = (iso: string) =>
      morningScan({
        ledger,
        config: CONFIG,
        recipes: RECIPES,
        provider: fakeProvider(market()),
        alertsDir: dir,
        now: new Date(iso),
      });
    const target = nextTradingDay(market().get("UP1")?.at(-1)?.date ?? "");
    // 1:30 PM MT on the session the plans are for: past the 1:15 PM last entry time.
    const late = await at(`${target}T19:30:00Z`);
    assert.match(late.tooLate ?? "", /last entry time for today \(1:15 PM MT\) has passed/);
    assert.equal(late.alerts.length, 0);
    assert.equal(ledger.proposals().length, 0, "nothing is even logged");
    // Overnight (10:51 PM MT the night before) the same plans are made as at 6:08 AM.
    const night = await at(`${target}T04:51:00Z`);
    assert.equal(night.tooLate, undefined);
    assert.equal(night.alerts.length, 3);
  }),
);
