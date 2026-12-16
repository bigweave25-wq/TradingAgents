import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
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
// day-trade places. Each has its own budget; intraday ideas still count every open day trade.

const CONFIG: DeskConfig = { ...BASE, risk: { ...BASE.risk, maxCorrelation: 2, maxOpenDayTrades: 2 } };
const LONG = recipe("long");
const NOW = new Date("2024-07-15T12:00:00Z");

function market(): Map<string, Bar[]> {
  return new Map([
    ["UP1", series(80, (i) => 50 + i * 0.5)],
    ["UP2", series(80, (i) => 60 + i * 0.55)],
    ["UP3", series(80, (i) => 70 + i * 0.6)],
    ["UP4", series(80, (i) => 80 + i * 0.65)],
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

async function morningAlerts(seed: (ledger: Ledger, session: string) => void): Promise<number> {
  const dir = mkdtempSync(join(tmpdir(), "budget-"));
  const ledger = new Ledger(":memory:");
  try {
    const data = market();
    seed(ledger, data.get("UP1")?.at(-1)?.date ?? "");
    const result = await morningScan({
      ledger,
      config: CONFIG,
      recipes: [LONG],
      provider: fakeProvider(data),
      alertsDir: dir,
      now: NOW,
    });
    assert.equal(result.watchOnly, null, "the morning list is not watch-only");
    return result.alerts.length;
  } finally {
    ledger.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

test("the pre-market run's alerts leave the morning plans their whole budget", async () => {
  const clean = await morningAlerts(() => undefined);
  assert.equal(clean, 2, "the morning list fills its 2 open day-trade places");
  // As many pre-market alerts as the whole daily budget: before, the morning list sent nothing.
  const after = await morningAlerts((ledger, session) =>
    preMarketAlerts(ledger, session, ["PM1", "PM2", "PM3"]),
  );
  assert.equal(after, clean);
});

test("intraday ideas have their own daily budget, counted apart from the morning's", () => {
  const ledger = new Ledger(":memory:");
  try {
    preMarketAlerts(ledger, "2024-04-19", ["PM1", "PM2"]);
    const state = deskState(ledger, CONFIG, "2024-04-19", NOW);
    assert.equal(state.alertsToday, 0, "intraday alerts don't spend the morning's budget");
    assert.equal(state.intradayAlertsToday, 2);
    assert.equal(state.openDayTrades?.size, 2, "they still count as open day trades for intraday ideas");
  } finally {
    ledger.close();
  }
  assert.equal(intradayBudget(CONFIG), DEFAULT_INTRADAY_ALERTS);
  assert.equal(
    intradayBudget({
      intraday: { startAfterOpenMinutes: 15, stopBeforeOutByMinutes: 30, maxAlertsPerDay: 1 },
    }),
    1,
  );
  // The shipped desk: 5 morning alerts and 2 intraday ones at most, plus the one moonshot.
  const desk = loadConfig();
  assert.equal(desk.risk.maxAlertsPerDay, 5);
  assert.equal(intradayBudget(desk), 2);
  const raw = JSON.parse(readFileSync(new URL("../config/desk.json", import.meta.url), "utf8"));
  assert.equal(raw.risk.maxOpenDayTrades, 2);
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

test("a spent morning budget doesn't stop an intraday idea; a spent intraday budget does", async () => {
  const ledger = new Ledger(":memory:");
  try {
    // The morning's budget of 3 is spent (by watch-list pings): the intraday idea still has its own.
    for (let i = 0; i < CONFIG.risk.maxAlertsPerDay; i++) countWatchPing(ledger, TODAY);
    const r = await scan(ledger);
    assert.equal(r.watchOnly, null);
    assert.equal(r.alerts.length, 1);
  } finally {
    ledger.close();
  }
  const full = new Ledger(":memory:");
  try {
    preMarketAlerts(full, SESSION, ["PM1", "PM2"]);
    const r = await scan(full);
    assert.equal(r.alerts.length, 0);
    assert.match(r.watchOnly ?? "", /the daily budget of 2 intraday alerts is spent/);
  } finally {
    full.close();
  }
});
