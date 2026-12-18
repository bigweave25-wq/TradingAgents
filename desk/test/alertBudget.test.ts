import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { INTRADAY_SUFFIX } from "../src/core/buckets.ts";
import { nextTradingDay, zonedInstant } from "../src/core/calendar.ts";
import { loadConfig } from "../src/core/config.ts";
import { Ledger } from "../src/core/db.ts";
import type { Bar, DeskConfig, Proposal } from "../src/core/types.ts";
import type { LiveQuote } from "../src/data/alpaca.ts";
import { intradayScan } from "../src/flow/intraday.ts";
import { morningScan } from "../src/flow/morning.ts";
import { DEFAULT_INTRADAY_ALERTS, deskState, intradayBudget } from "../src/flow/state.ts";
import { countWatchPing } from "../src/flow/watchList.ts";
import { CONFIG as BASE, fakeProvider, recipe, series } from "./helpers.ts";

// E2E-2: the pre-market intraday run must not use up the morning plans' alert budget or their open
// day-trade places, and neither limit may grow for it: morning plans and intraday ideas together stay
// within risk.maxAlertsPerDay and risk.maxOpenDayTrades. Intraday ideas use only their share of the
// alerts (intraday.maxAlertsPerDay) and, before the open, leave the morning a day-trade place.

const CONFIG: DeskConfig = { ...BASE, risk: { ...BASE.risk, maxCorrelation: 2, maxOpenDayTrades: 2 } };
/** The shipped budget: 5 alerts a day, with day-trade places to spare so the alert budget is what binds. */
const FIVE: DeskConfig = {
  ...CONFIG,
  watchlist: ["UP1", "UP2", "UP3", "UP4", "UP5", "UP6"],
  risk: { ...CONFIG.risk, maxAlertsPerDay: 5, maxOpenDayTrades: 10, maxPositionPct: 5 },
};
const LONG = recipe("long");
const NOW = new Date("2024-07-15T12:00:00Z");

function market(): Map<string, Bar[]> {
  return new Map([
    ["UP1", series(80, (i) => (50 + i * 0.5) * (1 + 0.005 * Math.sin(i * 0.5 + 0.0)))],
    ["UP2", series(80, (i) => (60 + i * 0.55) * (1 + 0.005 * Math.sin(i * 0.87 + 1.1)))],
    ["UP3", series(80, (i) => (70 + i * 0.6) * (1 + 0.005 * Math.sin(i * 1.24 + 2.2)))],
    ["UP4", series(80, (i) => (80 + i * 0.65) * (1 + 0.005 * Math.sin(i * 1.61 + 3.3)))],
    ["UP5", series(80, (i) => (90 + i * 0.7) * (1 + 0.005 * Math.sin(i * 1.98 + 4.4)))],
    ["UP6", series(80, (i) => (100 + i * 0.75) * (1 + 0.005 * Math.sin(i * 2.35 + 5.5)))],
  ]);
}

/** Pre-market intraday alerts already out for the session, on stocks the morning list doesn't plan. */
function preMarketAlerts(ledger: Ledger, session: string, symbols: readonly string[]): void {
  for (const symbol of symbols) {
    const recipeId = `${LONG.id}${INTRADAY_SUFFIX}`;
    const p: Proposal = {
      id: `${session}:${symbol}:${recipeId}`,
      runId: "pre",
      recipeId,
      agent: "rico",
      symbol,
      side: "long",
      basedOn: session,
      entryLow: 20,
      entryHigh: 20.2,
      stop: 19,
      target1: 23,
      target2: 24,
      atr: 1,
      lastClose: 19.9,
      avgVolume: 2e6,
      score: 9,
      why: "spotted before the open on thin pre-market prices",
    };
    ledger.addProposal(p, 1, "alerted");
    ledger.addAlert({
      id: `alert:${p.id}`,
      proposalId: p.id,
      shares: 1,
      riskDollars: 1.2,
      outBy: "13:45",
      text: "PRE-MARKET IDEA",
      createdAt: "2024-07-15T10:33:00Z",
    });
  }
}

async function morningRun(
  seed: (ledger: Ledger, session: string) => void,
  config: DeskConfig = CONFIG,
): Promise<{ alerts: number; openDayTrades: number; alertsToday: number }> {
  const dir = mkdtempSync(join(tmpdir(), "budget-"));
  const ledger = new Ledger(":memory:");
  try {
    const data = market();
    const session = data.get("UP1")?.at(-1)?.date ?? "";
    seed(ledger, session);
    const result = await morningScan({
      ledger,
      config,
      recipes: [LONG],
      provider: fakeProvider(data),
      alertsDir: dir,
      now: NOW,
    });
    const after = deskState(ledger, config, session, NOW);
    return {
      alerts: result.alerts.length,
      openDayTrades: after.openDayTrades?.size ?? 0,
      alertsToday: after.alertsToday,
    };
  } finally {
    ledger.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

test("with 2 intraday day trades open, the morning sends no more day trades: the cap of 2 holds", async () => {
  const clean = await morningRun(() => undefined);
  assert.equal(clean.alerts, 2, "the morning list fills its 2 open day-trade places");
  const one = await morningRun((ledger, session) => preMarketAlerts(ledger, session, ["PM1"]));
  assert.equal(one.alerts, 1);
  assert.equal(one.openDayTrades, 2);
  const two = await morningRun((ledger, session) => preMarketAlerts(ledger, session, ["PM1", "PM2"]));
  assert.equal(two.alerts, 0);
  assert.equal(two.openDayTrades, 2, "never more than risk.maxOpenDayTrades open at once");
});

test("morning and intraday alerts together never pass risk.maxAlertsPerDay", async () => {
  const clean = await morningRun(() => undefined, FIVE);
  assert.equal(clean.alerts, 5, "the morning list alone fills the daily budget of 5");
  for (const pre of [["PM1"], ["PM1", "PM2"]]) {
    const r = await morningRun((ledger, session) => preMarketAlerts(ledger, session, pre), FIVE);
    assert.equal(r.alerts, 5 - pre.length, `${pre.length} pre-market alert(s) out`);
    assert.equal(r.alertsToday, 5);
  }
});

test("intraday alerts spend the shared daily budget and are counted for their share", () => {
  const ledger = new Ledger(":memory:");
  try {
    preMarketAlerts(ledger, "2024-04-19", ["PM1", "PM2"]);
    const state = deskState(ledger, CONFIG, "2024-04-19", NOW);
    assert.equal(state.alertsToday, 2, "intraday alerts spend the shared daily budget");
    assert.equal(state.intradayAlertsToday, 2);
    assert.equal(state.openDayTrades?.size, 2, "they count as open day trades for every idea");
  } finally {
    ledger.close();
  }
  assert.equal(intradayBudget(CONFIG), DEFAULT_INTRADAY_ALERTS);
  const share = (maxAlertsPerDay: number, intradayAlerts: number) =>
    intradayBudget({
      risk: { ...CONFIG.risk, maxAlertsPerDay },
      intraday: { startAfterOpenMinutes: 15, stopBeforeOutByMinutes: 30, maxAlertsPerDay: intradayAlerts },
    });
  assert.equal(share(5, 1), 1);
  assert.equal(share(1, 2), 1, "the share is never more than the whole budget");
  // The shipped desk: 5 alerts a day in all, at most 2 of them intraday, plus the one moonshot.
  const desk = loadConfig();
  assert.equal(desk.risk.maxAlertsPerDay, 5);
  assert.equal(intradayBudget(desk), 2);
  const raw = JSON.parse(readFileSync(new URL("../config/desk.json", import.meta.url), "utf8"));
  assert.equal(raw.risk.maxOpenDayTrades, 2);
});

test("loadConfig refuses an intraday share above the whole daily budget", () => {
  const raw = JSON.parse(readFileSync(new URL("../config/desk.json", import.meta.url), "utf8"));
  const dir = mkdtempSync(join(tmpdir(), "budget-config-"));
  try {
    const path = join(dir, "desk.json");
    writeFileSync(path, JSON.stringify({ ...raw, intraday: { ...raw.intraday, maxAlertsPerDay: 50 } }));
    assert.throws(
      () => loadConfig(path),
      /intraday\.maxAlertsPerDay" must not be above "risk\.maxAlertsPerDay"/,
    );
    writeFileSync(path, JSON.stringify({ ...raw, intraday: { ...raw.intraday, maxAlertsPerDay: 5 } }));
    assert.equal(intradayBudget(loadConfig(path)), 5);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- The intraday scan's side ---

const PULL = series(80, (i) => (i < 76 ? 50 + 0.5 * i : 84.5));
const SESSION = (PULL.at(-1) as Bar).date;
const TODAY = nextTradingDay(SESSION);
const at = (hhmm: string) => zonedInstant(TODAY, hhmm, "America/New_York");
const DESK: DeskConfig = {
  ...CONFIG,
  watchlist: ["PULL"],
  risk: { ...CONFIG.risk, maxOpenDayTrades: 5 },
  intraday: { startAfterOpenMinutes: 15, stopBeforeOutByMinutes: 60 },
};

function quote(now: Date): Map<string, LiveQuote> {
  return new Map([
    [
      "PULL",
      {
        symbol: "PULL",
        today: { date: TODAY, open: 85, high: 89, low: 84.8, close: 88.8, volume: 2e6 },
        last: 88.8,
        at: new Date(now.getTime() - 60_000).toISOString(),
      },
    ],
  ]);
}

const scan = (ledger: Ledger, config = DESK) =>
  intradayScan({
    ledger,
    config,
    recipes: [LONG],
    provider: fakeProvider(new Map([["PULL", PULL]])),
    live: async () => quote(at("11:00")),
    now: at("11:00"),
  });

test("a spent daily budget stops an intraday idea, and so does a spent intraday share", async () => {
  const ledger = new Ledger(":memory:");
  try {
    // The shared budget of 3 is spent (by watch-list pings): no intraday alert on top of it.
    for (let i = 0; i < CONFIG.risk.maxAlertsPerDay; i++) countWatchPing(ledger, TODAY);
    const r = await scan(ledger);
    assert.equal(r.alerts.length, 0);
    assert.match(r.watchOnly ?? "", /the daily budget of 3 alerts is spent/);
  } finally {
    ledger.close();
  }
  const room = new Ledger(":memory:");
  try {
    countWatchPing(room, TODAY); // 1 of 3 spent: room for an intraday idea
    const r = await scan(room);
    assert.equal(r.alerts.length, 1);
  } finally {
    room.close();
  }
  const full = new Ledger(":memory:");
  try {
    preMarketAlerts(full, SESSION, ["PM1", "PM2"]); // 2 of 3 spent, all of the intraday share
    const r = await scan(full);
    assert.equal(r.alerts.length, 0);
    assert.match(r.watchOnly ?? "", /the daily budget of 2 intraday alerts is spent/);
  } finally {
    full.close();
  }
});

test("before the open, intraday ideas leave the morning plans a day-trade place", async () => {
  const two: DeskConfig = {
    ...DESK,
    risk: { ...DESK.risk, maxOpenDayTrades: 2 },
    intraday: { startAfterOpenMinutes: 15, stopBeforeOutByMinutes: 60, preMarketStart: "06:00" },
  };
  const run = (ledger: Ledger, now: Date) =>
    intradayScan({
      ledger,
      config: two,
      recipes: [LONG],
      provider: fakeProvider(new Map([["PULL", PULL]])),
      live: async () => quote(now),
      now,
    });
  const pre = new Ledger(":memory:");
  try {
    const r = await run(pre, at("08:15")); // 6:15 AM MT, pre-market: the first place is free
    assert.equal(r.alerts.length, 1);
  } finally {
    pre.close();
  }
  const held = new Ledger(":memory:");
  try {
    preMarketAlerts(held, SESSION, ["PM1"]); // 1 of 2 places held by an intraday idea
    const r = await run(held, at("08:15"));
    assert.equal(r.alerts.length, 0);
    assert.match(r.vetoed[0]?.reasons.join("; ") ?? "", /kept for the morning plans/);
  } finally {
    held.close();
  }
  const session = new Ledger(":memory:");
  try {
    preMarketAlerts(session, SESSION, ["PM1"]); // in the session the last place is anyone's
    const r = await run(session, at("11:00"));
    assert.equal(r.alerts.length, 1);
  } finally {
    session.close();
  }
});
