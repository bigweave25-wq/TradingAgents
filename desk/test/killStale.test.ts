import assert from "node:assert/strict";
import { test } from "node:test";
import { nextTradingDay, zonedInstant } from "../src/core/calendar.ts";
import { Ledger } from "../src/core/db.ts";
import type { Bar, DeskConfig } from "../src/core/types.ts";
import type { LiveQuote } from "../src/data/alpaca.ts";
import { digestText, morningDelivery } from "../src/flow/digest.ts";
import { intradayScan } from "../src/flow/intraday.ts";
import { phoneStop } from "../src/flow/state.ts";
import { runStockChecks } from "../src/flow/stockChecks.ts";
import { lastScores, quietPings, takeQuietPings, watch } from "../src/flow/watchList.ts";
import { CONFIG, fakeProvider, recipe, series } from "./helpers.ts";

const LONG = recipe("long");
const BARS = series(80, (i) => (i < 76 ? 50 + 0.5 * i : 84.5));
const SESSION = (BARS.at(-1) as Bar).date;
const TODAY = nextTradingDay(SESSION);
const at = (hhmm: string) => zonedInstant(TODAY, hhmm, "America/New_York");
const QUIET: DeskConfig = {
  ...CONFIG,
  watchlist: ["PULL"],
  intraday: {
    preMarketStart: "02:30",
    digestAt: "06:30",
    startAfterOpenMinutes: 15,
    stopBeforeOutByMinutes: 30,
  },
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

/** A pre-market idea at 6:15 AM MT, held for the 6:30 AM MT morning list. */
async function heldIdea(ledger: Ledger) {
  const now = at("08:15");
  const pre = await intradayScan({
    ledger,
    config: QUIET,
    recipes: [LONG],
    provider: fakeProvider(new Map([["PULL", BARS]])),
    live: async () => quote(now),
    now,
  });
  assert.equal(pre.alerts.length, 1);
  assert.equal(morningDelivery(ledger, QUIET, pre.alerts, now).hold, true);
  return pre.alerts;
}

for (const [name, key] of [
  ["kill switch", "kill_switch"],
  ["drawdown halt", "halted"],
] as const) {
  test(`${name}: the morning list sends no held alert, and none goes out after resume`, async () => {
    const ledger = new Ledger(":memory:");
    try {
      await heldIdea(ledger);
      ledger.setState(key, "on");
      assert.ok(phoneStop(ledger));
      const due = morningDelivery(ledger, QUIET, [], at("08:38"));
      assert.equal(due.alerts.length, 0, "no held alert");
      assert.equal(due.header, null, "no morning list");
      assert.ok(due.stopped);
      assert.equal(due.suppressed, 1);
      // Still on later: no retry either.
      assert.equal(morningDelivery(ledger, QUIET, [], at("10:00")).alerts.length, 0);
      // Resumed: the alert held during the stop never goes out.
      ledger.setState(key, "off");
      assert.equal(phoneStop(ledger), null);
      const after = morningDelivery(ledger, QUIET, [], at("10:05"));
      assert.equal(after.alerts.length, 0);
      assert.match(after.header ?? "", /Nothing passed every check/);
    } finally {
      ledger.close();
    }
  });
}

test("kill switch: an alert left behind by a failed send is not retried", async () => {
  const ledger = new Ledger(":memory:");
  try {
    await heldIdea(ledger);
    const due = morningDelivery(ledger, QUIET, [], at("08:38"));
    assert.equal(due.alerts.length, 1);
    ledger.setState(due.key as string, "sent"); // the list went, the alert itself did not
    ledger.setState("kill_switch", "on");
    assert.equal(morningDelivery(ledger, QUIET, [], at("10:00")).alerts.length, 0);
  } finally {
    ledger.close();
  }
});

test("a held alert past its entry cutoff is dropped from the morning list, and the list says so", async () => {
  const ledger = new Ledger(":memory:");
  try {
    const [alert] = await heldIdea(ledger);
    const outBy = zonedInstant(TODAY, alert?.outBy ?? "13:45", QUIET.timezone);
    // 20 minutes before the out-by time: past the last entry (30 minutes before), before the out-by.
    const late = new Date(outBy.getTime() - 20 * 60_000);
    const due = morningDelivery(ledger, QUIET, [], late);
    assert.equal(due.alerts.length, 0, "a stale price is never sent");
    assert.equal(due.stale, 1);
    assert.match(due.header ?? "", /1 held idea dropped: too late to enter/);
    // Two hours after the out-by time (the late runs of Dec 16): the same.
    const ledger2 = new Ledger(":memory:");
    await heldIdea(ledger2);
    const due2 = morningDelivery(ledger2, QUIET, [], new Date(outBy.getTime() + 2 * 3_600_000));
    assert.equal(due2.alerts.length, 0);
    assert.equal(due2.stale, 1);
    ledger2.close();
  } finally {
    ledger.close();
  }
});

test("a morning list that failed to send still counts the stale ideas it dropped, next run", async () => {
  const ledger = new Ledger(":memory:");
  try {
    const [alert] = await heldIdea(ledger);
    const outBy = zonedInstant(TODAY, alert?.outBy ?? "13:45", QUIET.timezone);
    const late = new Date(outBy.getTime() - 20 * 60_000);
    const first = morningDelivery(ledger, QUIET, [], late);
    assert.equal(first.stale, 1);
    // The send failed, so its key was never set. The next run finds nothing new to drop...
    const again = morningDelivery(ledger, QUIET, [], new Date(late.getTime() + 15 * 60_000));
    assert.equal(again.stale, 0, "dropped once, logged once");
    // ...but its list still says how many were dropped today.
    assert.equal(again.staleForList, 1);
    assert.match(again.header ?? "", /1 held idea dropped: too late to enter/);
    // Once the list went, later runs say nothing more about it.
    ledger.setState(again.key as string, "sent");
    assert.equal(morningDelivery(ledger, QUIET, [], new Date(late.getTime() + 30 * 60_000)).header, null);
  } finally {
    ledger.close();
  }
});

test("the morning list counts stale ideas even when nothing is left", () => {
  const ledger = new Ledger(":memory:");
  const text = digestText(ledger, QUIET, [], at("12:00"), null, 2);
  assert.match(text, /Nothing passed every check/);
  assert.match(text, /2 held ideas dropped: too late to enter/);
  ledger.close();
});

// Watch-list pings.
const UP = series(250, (i) => 50 + i * 0.2);
const DOWN = series(250, (i) => 120 - i * 0.2);
const checks = (ledger: Ledger, bars: Bar[], sent: string[], now: Date) =>
  runStockChecks({
    ledger,
    config: CONFIG,
    recipes: [],
    bars: async () => bars,
    send: async (text) => {
      sent.push(text);
    },
    now,
    catalystsPath: "/nonexistent/catalysts.json",
  });

test("watch pings: none while the kill switch is on", async () => {
  const ledger = new Ledger(":memory:");
  watch(ledger, ["SWING"]);
  const sent: string[] = [];
  const noon = new Date("2024-07-15T18:00:00Z"); // 12:00 PM MT
  await checks(ledger, UP, sent, noon);
  ledger.setState("kill_switch", "on");
  const run = await checks(ledger, DOWN, sent, noon);
  assert.deepEqual(run.pinged, []);
  assert.equal(sent.length, 0);
  ledger.close();
});

test("watch pings: outside 6 AM to 8 PM desk time they wait for the morning list", async () => {
  const ledger = new Ledger(":memory:");
  watch(ledger, ["SWING"]);
  const sent: string[] = [];
  const night = new Date("2024-07-16T04:00:00Z"); // 10:00 PM MT
  await checks(ledger, UP, sent, night);
  const start = lastScores(ledger).SWING;
  const run = await checks(ledger, DOWN, sent, night);
  assert.deepEqual(run.pinged, []);
  assert.deepEqual(run.quiet, ["SWING"]);
  assert.equal(sent.length, 0, "no ping in the night");
  assert.notEqual(lastScores(ledger).SWING, start, "the move is recorded once");
  assert.match(quietPings(ledger).join("\n"), /SWING score down/);
  // The morning list takes them, once.
  assert.equal(takeQuietPings(ledger).length, 1);
  assert.deepEqual(quietPings(ledger), []);
  // 5:59 AM MT is still quiet; 6:00 AM MT is not.
  assert.deepEqual((await checks(ledger, UP, sent, new Date("2024-07-16T11:59:00Z"))).quiet, ["SWING"]);
  ledger.close();
});
