import assert from "node:assert/strict";
import { test } from "node:test";
import { Ledger } from "../src/core/db.ts";
import { checkEarningsRequest, GuardError } from "../src/core/guard.ts";
import type { Proposal } from "../src/core/types.ts";
import {
  blackout,
  EarningsError,
  earningsBlackout,
  earningsStatus,
  parseCalendar,
  refreshEarnings,
} from "../src/data/earnings.ts";
import { deskState } from "../src/flow/state.ts";
import { buildDashboard } from "../src/report/dashboard.ts";
import { rule } from "../src/risk/riskDesk.ts";
import { CONFIG } from "./helpers.ts";

const KEY = "SECRETKEY123";
// The calendar's real shape (checked against Alpha Vantage), with a blank and both kinds of timing.
const CSV = [
  "symbol,name,reportDate,fiscalDateEnding,estimate,currency,timeOfTheDay",
  "AAA,AAA CORP,2026-12-16,2026-11-30,1.2,USD,pre-market",
  "BBB,BBB INC,2026-12-15,2026-11-30,0.5,USD,post-market",
  "CCC,CCC INC,2026-12-16,2026-11-30,,USD,post-market",
  "DDD,DDD INC,2026-12-16,2026-11-30,,USD,",
  "EEE,EEE INC,2026-12-15,2026-11-30,,USD,pre-market",
  "FFF,FFF INC,2027-03-01,2026-12-31,,USD,",
].join("\r\n");
const ok = (body: string) => async () => new Response(body, { status: 200 });

test("the guard allows only a GET of the earnings calendar or a company overview", () => {
  assert.ok(checkEarningsRequest(`https://www.alphavantage.co/query?function=EARNINGS_CALENDAR&apikey=x`));
  assert.ok(checkEarningsRequest(`https://www.alphavantage.co/query?function=OVERVIEW&symbol=AAPL&apikey=x`));
  for (const bad of [
    "https://www.alphavantage.co/query?function=TIME_SERIES_DAILY&apikey=x",
    "http://www.alphavantage.co/query?function=EARNINGS_CALENDAR",
    "https://www.alphavantage.co/other?function=EARNINGS_CALENDAR",
    "https://evil.example/query?function=EARNINGS_CALENDAR",
  ])
    assert.throws(() => checkEarningsRequest(bad), GuardError, bad);
  assert.throws(
    () => checkEarningsRequest("https://www.alphavantage.co/query?function=EARNINGS_CALENDAR", "POST"),
    GuardError,
  );
});

test("the calendar is parsed, and a refusal in JSON is an error", () => {
  const c = parseCalendar(CSV);
  assert.deepEqual(c.get("AAA"), [{ date: "2026-12-16", time: "pre-market" }]);
  assert.deepEqual(c.get("DDD"), [{ date: "2026-12-16", time: "" }]);
  assert.throws(() => parseCalendar('{"Information": "rate limit"}'), EarningsError);
});

test("blackout: the trade day unless after its close, the plan's day unless before its open", () => {
  // Plan made on Tuesday 12-15 for Wednesday 12-16.
  const c = parseCalendar(CSV);
  const on = (s: string) => blackout(c.get(s), "2026-12-15", "2026-12-16");
  assert.equal(on("AAA"), "reports earnings before the open on 2026-12-16");
  assert.equal(on("BBB"), "reports earnings after the close on 2026-12-15");
  assert.equal(on("CCC"), null, "after Wednesday's close: the trade is out by then");
  assert.equal(on("DDD"), "reports earnings on 2026-12-16", "unknown timing counts");
  assert.equal(on("EEE"), null, "before Tuesday's open: already in the plan's bar");
  assert.equal(on("FFF"), null);
});

test("the calendar is fetched once a day, kept through failures, and never leaks the key", async () => {
  const ledger = new Ledger(":memory:");
  assert.equal((await refreshEarnings(ledger, { key: undefined })).on, false);
  assert.match(earningsStatus(ledger).note, /no ALPHAVANTAGE_API_KEY secret/);

  const urls: string[] = [];
  const get = async (url: string) => {
    urls.push(url);
    return ok(CSV)();
  };
  const t0 = new Date("2026-12-15T13:00:00Z");
  const first = await refreshEarnings(ledger, { key: KEY, get, now: t0 });
  assert.equal(first.on, true);
  assert.match(first.note, /calendar of 2026-12-15, 5 reports/);
  assert.match(urls[0] ?? "", /function=EARNINGS_CALENDAR&horizon=3month&apikey=SECRETKEY123/);
  await refreshEarnings(ledger, { key: KEY, get, now: new Date("2026-12-15T19:00:00Z") });
  assert.equal(urls.length, 1, "once a day");

  // The next day the call fails: yesterday's calendar still counts.
  const boom = async (): Promise<Response> => {
    throw new TypeError(`fetch failed for apikey=${KEY}`);
  };
  const next = await refreshEarnings(ledger, { key: KEY, get: boom, now: new Date("2026-12-16T13:00:00Z") });
  assert.equal(next.on, true);
  assert.match(next.note, /calendar of 2026-12-15 \(today's refresh failed: Alpha Vantage unreachable\)/);
  assert.doesNotMatch(JSON.stringify(next), /SECRETKEY/);

  // Within the hour it doesn't call again (the free key allows 25 calls a day).
  let calls = 0;
  await refreshEarnings(ledger, {
    key: KEY,
    get: async () => {
      calls++;
      return ok(CSV)();
    },
    now: new Date("2026-12-16T13:30:00Z"),
  });
  assert.equal(calls, 0);

  // A week on with no fresh calendar, it says so and checks nothing.
  const late = await refreshEarnings(ledger, {
    key: KEY,
    get: ok('{"Information":"limit"}'),
    now: new Date("2026-12-23T13:00:00Z"),
  });
  assert.equal(late.on, false);
  assert.match(late.note, /unavailable \(Alpha Vantage refused the request \(limit or key\)\)/);
  assert.equal(earningsBlackout(ledger, "2026-12-22", new Date("2026-12-23T13:00:00Z")).size, 0);
  ledger.close();
});

test("the Risk Desk turns down a stock reporting around the session, and the dashboard says why", async () => {
  const ledger = new Ledger(":memory:");
  const now = new Date("2026-12-15T13:00:00Z");
  await refreshEarnings(ledger, { key: KEY, get: ok(CSV), now });
  const state = deskState(ledger, CONFIG, "2026-12-15", now);
  assert.deepEqual([...(state.earnings?.keys() ?? [])].sort(), ["AAA", "BBB", "DDD"]);

  const idea = (symbol: string): Proposal => ({
    id: `2026-12-15:${symbol}:r`,
    runId: "run",
    recipeId: "r",
    agent: "rico",
    symbol,
    side: "long",
    basedOn: "2026-12-15",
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
  });
  const no = rule(idea("AAA"), state, CONFIG);
  assert.equal(no.approved, false);
  assert.match(
    no.vetoes.join(";"),
    /AAA reports earnings before the open on 2026-12-16: no new trades around earnings/,
  );
  assert.equal(rule(idea("CCC"), state, CONFIG).approved, true);
  assert.equal(deskState(ledger, CONFIG, "", now).earnings?.size, 0, "no session, no blackout");

  const html = buildDashboard(ledger, CONFIG, null, now);
  assert.match(html, /Earnings blackout: <span class="">on: calendar of 2026-12-15/);
  assert.doesNotMatch(html, /SECRETKEY|apikey/i);
  ledger.close();
});
