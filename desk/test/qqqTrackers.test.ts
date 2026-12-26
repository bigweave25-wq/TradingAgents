import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { isTradingDay, zonedInstant } from "../src/core/calendar.ts";
import { Ledger } from "../src/core/db.ts";
import type { Bar } from "../src/core/types.ts";
import type { MinuteBar } from "../src/engine/gradeMinutes.ts";
import { shiftDays } from "../src/lab/backtest.ts";
import {
  breakoutDay,
  dipTrades,
  type FiveMinuteBar,
  fiveMinutes,
  rsi,
  TRACKERS,
  trackerRecord,
  trackerRound,
  worstFall,
} from "../src/lab/qqqTrackers.ts";

/** Five-minute bars from 9:30, each [open, high, low, close]. */
const session = (...rows: [number, number, number, number][]): FiveMinuteBar[] =>
  rows.map(([open, high, low, close], i) => ({ at: 570 + i * 5, open, high, low, close }));

const flat = (price: number, n: number): [number, number, number, number][] =>
  Array.from({ length: n }, () => [price, price, price, price]);

const near = (a: number | undefined, b: number, what?: string) =>
  assert.ok(a !== undefined && Math.abs(a - b) < 1e-9, `${what ?? ""} ${a} is not ${b}`);

test("the rules' numbers are the ones that were tested", () => {
  assert.equal(TRACKERS.symbol, "QQQ");
  assert.equal(TRACKERS.since, "2026-12-28");
  const { width, toEntry, maxEntries, lastEntry, out, risk, cost } = TRACKERS.breakout;
  assert.deepEqual(
    [width, toEntry, maxEntries, lastEntry, out, risk, cost],
    [0.25, 0.5, 3, 780, 955, 0.01, 0.0001],
  );
  const d = TRACKERS.dip;
  assert.deepEqual(
    [d.rsi, d.buyBelow, d.sellAbove, d.trend, d.trendBack, d.average, d.under, d.cost],
    [3, 22, 55, 100, 5, 10, 0.99, 0.001],
  );
});

test("the breakout buys a quarter range over the open and is out at 15:55, sized to the cash", () => {
  // Yesterday's range was 4, so the level is 101 and the stop 100. The price runs to 102 and stays.
  const bars = session([100, 100.5, 99.8, 100.4], [100.4, 102, 100.4, 102], ...flat(102, 76));
  const [t, ...rest] = breakoutDay(bars, 4);
  assert.equal(rest.length, 0);
  assert.equal(t?.side, 1);
  near(t?.entry, 101);
  near(t?.exit, 102);
  // 1% risk over a 1-point stop would need 1.01 times the account, so the position stops at the cash.
  near(t?.account, 102 / 101 - 1 - 0.0002);
});

test("a stop costs about the 1% at risk, and never more than the cash allows", () => {
  // A 40-point range: the stop is 10 away on a 110 entry, so 11% of the account is used.
  const bars = session([100, 111, 100, 111], [111, 111, 99, 99.5], ...flat(100, 76));
  const [t] = breakoutDay(bars, 40);
  near(t?.entry, 110);
  near(t?.exit, 100);
  near(t?.account, 0.11 * (100 / 110 - 1 - 0.0002));
});

test("after half a range in favor the stop is the entry price, from the next bar", () => {
  const bars = session([100, 103.1, 100, 103], [103, 103, 100.5, 100.6], ...flat(100.6, 76));
  const [t, ...rest] = breakoutDay(bars, 4);
  assert.equal(rest.length, 0);
  near(t?.exit, 101, "stopped at the entry, not a full range lower");
});

test("no more than three entries a day, and none from 13:00", () => {
  const swing: [number, number, number, number][] = [];
  for (let i = 0; i < 10; i++) swing.push([100, 101.2, 100, 101.2], [101.2, 101.2, 99.5, 100]);
  assert.equal(breakoutDay(session(...swing, ...flat(100, 58)), 4).length, 3);
  const late = session(...flat(100, 42), [100, 102, 100, 102], ...flat(102, 35));
  assert.equal(late[42]?.at, 780);
  assert.equal(breakoutDay(late, 4).length, 0);
  assert.equal(breakoutDay([], 4).length, 0);
});

/** One session of minute bars, `price(i)` at minute i, with extra bars outside regular hours. */
function minutesOf(date: string, price: (i: number) => number, n = 390): MinuteBar[] {
  const bell = zonedInstant(date, "09:30", "America/New_York").getTime();
  return Array.from({ length: n + 2 }, (_, k) => {
    const i = k - 1;
    const p = i < 0 || i >= n ? 9999 : price(i);
    return { t: new Date(bell + i * 60_000).toISOString(), open: p, high: p + 0.1, low: p - 0.1, close: p };
  });
}

test("minute bars become regular-hours five-minute bars, and stop at 13:00 on an early close", () => {
  const bars = fiveMinutes(
    "2026-12-28",
    minutesOf("2026-12-28", (i) => 100 + i),
  );
  assert.equal(bars.length, 78);
  assert.deepEqual(bars[1], { at: 575, open: 105, high: 109.1, low: 104.9, close: 109 });
  assert.equal(
    fiveMinutes(
      "2026-12-24",
      minutesOf("2026-12-24", () => 100),
    ).length,
    42,
  );
});

/** Daily bars on trading days up to `end`, closing at close(i). */
function dailyTo(end: string, n: number, close: (i: number) => number): Bar[] {
  const dates: string[] = [];
  for (let d = end; dates.length < n; d = shiftDays(d, -1)) if (isTradingDay(d)) dates.unshift(d);
  return dates.map((date, i) => {
    const c = close(i);
    return { date, open: c, high: c, low: c, close: c, volume: 1e6 };
  });
}

/** A long rise with a sharp four-day drop that ends at bar `at`, then a bounce. */
const dipAt = (at: number) => (i: number) =>
  i <= at - 4 ? 100 + i : i <= at ? 100 + at - 4 - (i - at + 4) * 3 : 100 + at - 4 + (i - at);

test("the dip rule buys the open after a sharp drop in a rising market and sells the bounce", () => {
  const bars = dailyTo("2027-03-31", 160, dipAt(140));
  const signal = bars[140] as Bar;
  const run = dipTrades(bars, "2026-01-01");
  assert.equal(run.open, null);
  // The drop is under the line a day or more before its last bar, and the sale is the first strong close.
  const [t] = run.closed;
  assert.ok(t && t.in <= (bars[141] as Bar).date && t.out >= signal.date, JSON.stringify(t));
  const into = bars.find((b) => b.date === t.in) as Bar;
  const out = bars.find((b) => b.date === t.out) as Bar;
  near(t.result, out.close / into.open - 1 - 0.002);
  // Cut before the bounce, the same trade is open, and nothing is recorded as closed.
  const cut = dipTrades(bars.slice(0, 141), "2026-01-01");
  assert.equal(cut.closed.length, 0);
  assert.equal(cut.open?.in, t.in);
  // Signals before the first day that counts are left out, and a falling market gives none.
  assert.equal(dipTrades(bars, (bars[145] as Bar).date).closed.length, 0);
  assert.equal(
    dipTrades(
      dailyTo("2027-03-31", 160, (i) => 400 - i),
      "2026-01-01",
    ).closed.length,
    0,
  );
});

test("RSI reads 100 after only rises and 0 after only falls", () => {
  assert.equal(rsi([1, 2, 3, 4], 3).at(-1), 100);
  assert.equal(rsi([4, 3, 2, 1], 3).at(-1), 0);
  assert.equal(rsi([1], 3)[0], null);
  near(worstFall([0.1, -0.2, 0.05]), 0.2);
});

/** A rise of three points through each session, so the breakout has one winning long a day. */
const rising = (date: string) => minutesOf(date, (i) => 500 + (i * 3) / 390);
const DAILY = async () => dailyTo("2027-02-26", 200, (i) => 400 + i);

test("each finished session is added once, in order, and a second run adds nothing", async () => {
  const ledger = new Ledger(":memory:");
  const asked: string[] = [];
  const minutes = async (_: string, date: string) => {
    asked.push(date);
    return rising(date);
  };
  const lines = await trackerRound({ ledger, daily: DAILY, minutes, today: "2027-01-02" });
  assert.match(lines[0] ?? "", /^QQQ PAPER TRACKERS .*no alerts and change no picks/);
  assert.deepEqual(
    trackerRecord(ledger).days.map((d) => d.date),
    ["2026-12-28", "2026-12-29", "2026-12-30", "2026-12-31"],
  );
  assert.deepEqual(asked.slice(0, 2), ["2026-12-23", "2026-12-24"], "the two sessions the range needs");
  assert.ok(trackerRecord(ledger).days.every((d) => d.trades === 1 && d.account > 0));
  assert.match(lines[1] ?? "", /over 4 sessions and 4 trades.*Holding QQQ: .*Too early to judge \(4 of 250/);
  const kept = ledger.getState("qqq-trackers");
  await trackerRound({ ledger, daily: DAILY, minutes, today: "2027-01-02" });
  assert.equal(ledger.getState("qqq-trackers"), kept);
});

test("a session without prices waits, and is passed over only once a later one has some", async () => {
  const ledger = new Ledger(":memory:");
  const gone = new Set(["2026-12-30", "2026-12-31"]);
  const minutes = async (_: string, date: string) => (gone.has(date) ? [] : rising(date));
  const lines = await trackerRound({ ledger, daily: DAILY, minutes, today: "2027-01-02" });
  assert.match(lines[1] ?? "", /2 sessions still to add/);
  assert.deepEqual(trackerRecord(ledger).missed, []);
  gone.delete("2026-12-31");
  await trackerRound({ ledger, daily: DAILY, minutes, today: "2027-01-09" });
  const record = trackerRecord(ledger);
  assert.deepEqual(record.missed, ["2026-12-30", "2026-12-31", "2027-01-04"]);
  assert.equal(record.days.at(-1)?.date, "2027-01-08");
  assert.equal(new Set(record.days.map((d) => d.date)).size, record.days.length);
});

test("after a gap, no session is scored from an older day's range", async () => {
  const ledger = new Ledger(":memory:");
  const minutes = async (_: string, date: string) => (date === "2026-12-29" ? [] : rising(date));
  await trackerRound({ ledger, daily: DAILY, minutes, today: "2027-01-02" });
  const early = trackerRecord(ledger);
  assert.deepEqual(
    early.days.map((d) => d.date),
    ["2026-12-28"],
  );
  assert.deepEqual(early.missed, [], "nothing is passed over until a later session is scored");
  await trackerRound({ ledger, daily: DAILY, minutes, today: "2027-01-09" });
  const record = trackerRecord(ledger);
  assert.deepEqual(record.missed, ["2026-12-29", "2026-12-30", "2026-12-31"]);
  assert.deepEqual(
    record.days.map((d) => d.date),
    ["2026-12-28", "2027-01-04", "2027-01-05", "2027-01-06", "2027-01-07", "2027-01-08"],
  );
});

test("trouble is one line and never an error", async () => {
  const ledger = new Ledger(":memory:");
  const down = async () => {
    throw new Error("prices are down");
  };
  const lines = await trackerRound({ ledger, daily: down, minutes: down, today: "2027-01-02" });
  assert.match(lines[1] ?? "", /no finished session yet.*4 sessions still to add \(prices are down\)/);
  assert.match(lines[2] ?? "", /No daily prices this run/);
  const none = await trackerRound({ ledger, daily: DAILY, minutes: null, today: "2027-01-02" });
  assert.match(none[1] ?? "", /no minute prices set up/);
  // A record that can't be read is left alone, not started over.
  ledger.setState("qqq-trackers", "{broken");
  const broken = await trackerRound({ ledger, daily: DAILY, minutes: null, today: "2027-01-02" });
  assert.match(broken[0] ?? "", /could not run/);
  assert.equal(ledger.getState("qqq-trackers"), "{broken");
});

test("nothing in the trade paths reads the trackers", () => {
  const src = new URL("../src/", import.meta.url).pathname;
  for (const dir of ["risk", "exec", "notify", "flow", "engine", "agents", "data", "core"]) {
    for (const f of readdirSync(join(src, dir))) {
      const text = readFileSync(join(src, dir, f), "utf8");
      assert.doesNotMatch(text, /qqqTrackers|qqq-trackers/, `${dir}/${f}`);
    }
  }
});
