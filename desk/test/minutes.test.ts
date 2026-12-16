import assert from "node:assert/strict";
import { test } from "node:test";
import { zonedInstant } from "../src/core/calendar.ts";
import { alpacaKeys, alpacaMinutes } from "../src/data/alpaca.ts";
import type { GradePlan } from "../src/engine/grade.ts";
import { gradeMinutes, type MinuteBar } from "../src/engine/gradeMinutes.ts";
import { PaperAdapter } from "../src/exec/paper.ts";
import type { OrderTicket } from "../src/exec/ticket.ts";
import { bar } from "./helpers.ts";

const NO_COST = { slippageBps: 0, commissionPerShare: 0 };
const DAY = "2024-07-02";
const OUT_BY = zonedInstant(DAY, "13:45", "America/Denver");
// Long: enter 100 to 100.5, stop 98.5, targets 104.5 and 106.5.
const LONG: GradePlan = {
  side: "long",
  entryLow: 100,
  entryHigh: 100.5,
  stop: 98.5,
  target1: 104.5,
  target2: 106.5,
  shares: 10,
};

/** Minutes from the 9:30 ET open, each [open, high, low, close]. */
function minutes(rows: [number, number, number, number][], from = 0): MinuteBar[] {
  const start = zonedInstant(DAY, "09:30", "America/New_York").getTime();
  return rows.map(([open, high, low, close], i) => ({
    t: new Date(start + (from + i) * 60_000).toISOString(),
    open,
    high,
    low,
    close,
  }));
}

test("minute bars settle what a daily bar can't: the target came before the stop", () => {
  // The day's range covers both the stop and both targets; the daily grader would call it a stop.
  const day = minutes([
    [100.2, 101, 100, 100.8],
    [100.8, 105, 100.7, 104.8],
    [104.8, 107, 104, 106.9],
    [106.9, 107, 98, 98.2],
  ]);
  const o = gradeMinutes("p", LONG, day, OUT_BY, NO_COST);
  assert.ok(o);
  assert.equal(o.fill, 100.2);
  assert.equal(o.status, "target2");
  assert.equal(o.exit, 105.5);
});

test("minute grading: no fill, expiry, a fill inside the day, the stop, and out at the out-by time", () => {
  assert.equal(
    gradeMinutes("p", LONG, minutes([[99, 99.5, 98.8, 99.2]]), OUT_BY, NO_COST)?.status,
    "no_fill",
  );
  assert.equal(
    gradeMinutes("p", LONG, minutes([[101, 102, 100.8, 101]]), OUT_BY, NO_COST)?.status,
    "expired",
  );
  const stopped = gradeMinutes(
    "p",
    LONG,
    minutes([
      [99.5, 99.8, 99.4, 99.7],
      [99.7, 100.1, 99.6, 100],
      [100, 100.2, 98.4, 98.6],
    ]),
    OUT_BY,
    NO_COST,
  );
  assert.equal(stopped?.fill, 100, "filled when it traded up to the entry");
  assert.equal(stopped?.status, "stop");
  assert.equal(stopped?.r, -0.75, "risk is measured from the far end of the range");
  // A minute after the out-by time (13:45 MT is 15:45 ET, minute 375) is ignored: out at the last close before it.
  const late = gradeMinutes(
    "p",
    LONG,
    [...minutes([[100.2, 101, 100, 101]]), ...minutes([[101, 110, 100.9, 109]], 380)],
    OUT_BY,
    NO_COST,
  );
  assert.equal(late?.status, "close");
  assert.equal(late?.exit, 101);
  assert.equal(gradeMinutes("p", LONG, [], OUT_BY, NO_COST), null);
});

test("an open-anchored plan on minute bars enters at the first minute's open", () => {
  const plan: GradePlan = {
    ...LONG,
    entryLow: 100,
    entryHigh: 100,
    stop: 98,
    target1: 104,
    target2: 104,
    anchor: "open",
  };
  const o = gradeMinutes(
    "p",
    plan,
    minutes([
      [103, 103.5, 102.5, 103],
      [103, 107.2, 103, 107],
    ]),
    OUT_BY,
    NO_COST,
  );
  assert.equal(o?.fill, 103);
  assert.equal(o?.status, "target2");
  assert.equal(o?.r, 2);
});

test("Alpaca minute bars: data host only, keys in headers, SIP first then IEX, pages followed", async () => {
  assert.equal(alpacaKeys({}), null);
  assert.deepEqual(alpacaKeys({ ALPACA_API_KEY: "k", ALPACA_SECRET_KEY: "s" }), { keyId: "k", secret: "s" });
  assert.deepEqual(alpacaKeys({ ALPACA_API_KEY_ID: "k2", ALPACA_API_SECRET_KEY: "s2" }), {
    keyId: "k2",
    secret: "s2",
  });
  const calls: string[] = [];
  const fake = (async (url: string, headers: Record<string, string> = {}) => {
    calls.push(url);
    assert.equal(headers["APCA-API-KEY-ID"], "k");
    const u = new URL(url);
    assert.equal(u.host, "data.alpaca.markets");
    if (u.searchParams.get("feed") === "sip") return new Response("{}", { status: 403 });
    const body = u.searchParams.get("page_token")
      ? { bars: [{ t: "2024-07-02T13:31:00Z", o: 2, h: 2, l: 2, c: 2 }], next_page_token: null }
      : { bars: [{ t: "2024-07-02T13:30:00Z", o: 1, h: 1, l: 1, c: 1 }], next_page_token: "p2" };
    return new Response(JSON.stringify(body), { status: 200 });
  }) as never;
  const bars = await alpacaMinutes({ keyId: "k", secret: "s" }, fake).minuteBars("AAPL", DAY);
  assert.deepEqual(
    bars.map((b) => b.open),
    [1, 2],
  );
  assert.equal(calls.length, 3);
  assert.match(calls[0] ?? "", /feed=sip/);
  assert.match(calls[1] ?? "", /timeframe=1Min.*feed=iex/);
  assert.match(calls[0] ?? "", /start=2024-07-02T13%3A30%3A00\.000Z/);
});

test("the paper adapter settles on minute bars when it has them and falls back to the daily bar", async () => {
  const ticket = {
    id: "ticket:p",
    proposalId: "p",
    symbol: "AAA",
    side: "long",
    quantity: 10,
    entry: { at: "open", low: 100, high: 100.5 },
    stop: 98.5,
    targets: [
      { price: 104.5, quantity: 5 },
      { price: 106.5, quantity: 5 },
    ],
    timeLimit: { after: "2024-07-01", session: DAY, outBy: "13:45", timezone: "MT" },
  } as unknown as OrderTicket;
  const daily = [bar(DAY, 100.2, 107, 98, 98.2)];
  const withMinutes = new PaperAdapter(
    NO_COST,
    {
      name: "fake",
      minuteBars: async () =>
        minutes([
          [100.2, 105, 100, 104.8],
          [104.8, 107, 98, 98.2],
        ]),
    },
    "America/Denver",
  );
  const m = await withMinutes.settle(ticket, daily);
  assert.equal(m?.basis, "minute");
  assert.equal(
    m?.status,
    "target1",
    "half out at 104.50; the second minute touched both, so the rest is stopped",
  );

  const failing = new PaperAdapter(NO_COST, {
    name: "fake",
    minuteBars: async () => {
      throw new Error("Alpaca answered 401");
    },
  });
  const d = await failing.settle(ticket, daily);
  assert.equal(d?.basis, "daily");
  assert.equal(d?.status, "stop", "the daily bar takes the stop first");
  assert.match(failing.lastFallback ?? "", /401/);
});

test("a minute that opens past the stop exits at that open, not at the stop", () => {
  const plan = {
    side: "long" as const,
    entryLow: 100,
    entryHigh: 101,
    stop: 98,
    target1: 104,
    target2: 106,
    shares: 10,
  };
  const t = (i: number) => new Date(Date.parse("2024-07-02T13:30:00Z") + i * 60_000).toISOString();
  const minutes = [
    { t: t(0), open: 100.5, high: 100.8, low: 100.2, close: 100.6 },
    { t: t(1), open: 96, high: 96.5, low: 95.5, close: 96.2 },
  ];
  const o = gradeMinutes("p", plan, minutes, new Date(t(30)), { slippageBps: 0, commissionPerShare: 0 });
  assert.equal(o?.status, "stop");
  assert.equal(o?.exit, 96);
});

test("a short closed out at its fill price is a flat 0, never -0", () => {
  const short: GradePlan = {
    ...LONG,
    side: "short",
    entryLow: 99.5,
    entryHigh: 100,
    stop: 101.5,
    target1: 95.5,
    target2: 93.5,
  };
  const o = gradeMinutes(
    "p",
    short,
    minutes([
      [99.8, 99.9, 99.6, 99.7],
      [99.7, 99.9, 99.5, 99.8],
    ]),
    OUT_BY,
    NO_COST,
  );
  assert.equal(o?.status, "close");
  assert.equal(o?.exit, o?.fill);
  assert.ok(Object.is(o?.r, 0) && Object.is(o?.pnl, 0), `r ${o?.r} and pnl ${o?.pnl} must be +0`);
});
