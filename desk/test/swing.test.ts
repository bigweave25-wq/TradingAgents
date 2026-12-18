import assert from "node:assert/strict";
import { test } from "node:test";
import { Ledger } from "../src/core/db.ts";
import type { Bar, Outcome } from "../src/core/types.ts";
import { morningScan } from "../src/flow/morning.ts";
import {
  holdSessions,
  openSwings,
  SWING,
  swingAlerted,
  swingLabel,
  swingRecord,
  swingRecordText,
  swingScan,
  swingTicket,
} from "../src/flow/swing.ts";
import { CONFIG, fakeProvider, recipe, series } from "./helpers.ts";

const HOLD3 = recipe("long-hold3", { holdDays: 3, target2R: 4 }, "challenger");
const SHORT3 = recipe("short-hold3", { side: "short", holdDays: 3, target2R: 4 }, "challenger");
const DAY = recipe("long");

function market(n = 80): Map<string, Bar[]> {
  return new Map([
    ["UP1", series(n, (i) => (50 + i * 0.5) * (1 + 0.005 * Math.sin(i * 0.5 + 0.0)))],
    ["UP2", series(n, (i) => (60 + i * 0.55) * (1 + 0.005 * Math.sin(i * 0.87 + 1.1)))],
    ["UP3", series(n, (i) => (70 + i * 0.6) * (1 + 0.005 * Math.sin(i * 1.24 + 2.2)))],
    ["UP4", series(n, (i) => (80 + i * 0.65) * (1 + 0.005 * Math.sin(i * 1.61 + 3.3)))],
    ["DOWN", series(n, (i) => (120 - i * 0.5) * (1 + 0.005 * Math.sin(i * 1.98 + 4.4)))],
    ["FLAT", series(n, () => 40)],
  ]);
}
const lastDate = (data: Map<string, Bar[]>) => data.get("UP1")?.at(-1)?.date ?? "";
/** 5:30 PM New York on the last bar's day: after the close. */
const afterClose = (date: string) => new Date(`${date}T21:30:00Z`);

test("holdSessions counts trading sessions after the plan's day", () => {
  assert.deepEqual(
    holdSessions("2024-03-28", 3),
    ["2024-04-01", "2024-04-02", "2024-04-03"],
    "skips Good Friday",
  );
});

test("the swing ticket is a bracket to type in by hand: stop-limit for one day, GTC stop and targets", () => {
  const p = {
    id: "x",
    runId: "r",
    recipeId: HOLD3.id,
    agent: "rico",
    symbol: "UP1",
    side: "long" as const,
    basedOn: "2024-03-28",
    entryLow: 10,
    entryHigh: 10.2,
    stop: 9.5,
    target1: 11.6,
    target2: 13,
    atr: 0.5,
    lastClose: 10,
    avgVolume: 2e6,
    score: 1,
    why: "",
  };
  const t = swingTicket(p, 21, 3);
  assert.match(t, /Entry: Stop limit, Day, Mon, Apr 1 only\. Stop \$10\.00, limit \$10\.20/);
  assert.match(t, /Cancel it if it opens above \$10\.20/, "a gap past the range is expired on paper");
  assert.match(t, /Stop loss: Sell 21 at \$9\.50 \(stop, GTC\)/);
  assert.match(t, /Sell 10 at \$11\.60 \(2\.0R\) and 11 at \$13\.00 \(4\.0R\), limit, GTC/);
  assert.match(t, /Valid until: the close of Wed, Apr 3 \(session 3\)/);
  assert.match(t, /places nothing/);
  assert.match(swingTicket(p, 0, 3), /nothing to place/);
});

test("after the close, swing recipes alert with the UNPROVEN label; the next morning does not repeat them", async () => {
  const ledger = new Ledger(":memory:");
  try {
    const data = market();
    const day = lastDate(data);
    const recipes = [DAY, HOLD3, SHORT3];
    const result = await swingScan({
      ledger,
      config: CONFIG,
      recipes,
      provider: fakeProvider(data),
      now: afterClose(day),
    });
    assert.equal(result.session, day);
    assert.ok(result.alerts.length >= 1 && result.alerts.length <= SWING.maxOpen);
    const a = result.alerts[0];
    assert.ok(a);
    assert.match(a.text, /^SWING ALERT, UNPROVEN \(paper only: 0 of 30 graded trades at this hold\)/);
    assert.match(a.text, /3-session hold/);
    assert.match(a.text, /OVERNIGHT RISK: sized at half the usual risk/);
    // Half the usual 0.5% risk of $10,000 is $25 at most.
    const far = a.proposal.side === "long" ? a.proposal.entryHigh : a.proposal.entryLow;
    assert.ok(a.shares * Math.abs(far - a.proposal.stop) <= 25 + 1e-9);
    assert.ok(a.shares * far <= (CONFIG.account.size * SWING.maxPositionPct) / 100 + 1e-9);
    // Its own record: logged as shadow, never as a day-trade alert.
    assert.equal(ledger.proposal(a.proposal.id)?.status, "shadow");
    assert.deepEqual(swingAlerted(ledger).length, result.alerts.length);
    // Each swing alert keeps the bars and recipe it came from, so `desk replay` can show it.
    for (const x of result.alerts) assert.equal(ledger.snapshot(x.proposal.id)?.bars.at(-1)?.date, day);
    // And the strategy panel's count, as the morning list's alerts carry it.
    for (const x of result.alerts) assert.match(x.text, /\nPANEL: (no other strategy flagged it|.*agree)/);
    // The day-trade recipe is not a swing recipe.
    assert.ok(result.alerts.every((x) => x.proposal.recipeId !== DAY.id));

    const again = await swingScan({
      ledger,
      config: CONFIG,
      recipes,
      provider: fakeProvider(data),
      now: afterClose(day),
    });
    assert.equal(again.alerts.length, 0, "the second review run sends nothing new");

    const morning = await morningScan({
      ledger,
      config: CONFIG,
      recipes,
      provider: fakeProvider(data),
      alertsDir: (await import("node:os")).tmpdir(),
      now: new Date(`${holdSessions(day, 1)[0]}T13:00:00Z`),
    });
    assert.ok(morning.repeats >= result.alerts.length, "the morning scan sees them as planned already");
  } finally {
    ledger.close();
  }
});

test("no more than the open-swing limit, and none before the close", async () => {
  const ledger = new Ledger(":memory:");
  try {
    const data = market();
    const day = lastDate(data);
    const many = [1, 2, 3, 4].map((i) => recipe(`long-hold${i + 1}`, { holdDays: i + 1 }, "challenger"));
    const early = await swingScan({
      ledger,
      config: CONFIG,
      recipes: many,
      provider: fakeProvider(data),
      now: new Date(`${day}T17:00:00Z`),
    });
    assert.equal(early.session, null, "1 PM New York: today's bar isn't finished");
    const result = await swingScan({
      ledger,
      config: CONFIG,
      recipes: many,
      provider: fakeProvider(data),
      now: afterClose(day),
    });
    assert.equal(result.alerts.length, SWING.maxOpen);
    assert.ok(result.skipped.some((s) => s.reasons.some((r) => /already open|already has a swing/.test(r))));
    assert.equal(openSwings(ledger, many, day).length, SWING.maxOpen);
  } finally {
    ledger.close();
  }
});

test("the kill switch and the market mood hold swing alerts back", async () => {
  const ledger = new Ledger(":memory:");
  try {
    const data = market();
    const day = lastDate(data);
    ledger.setState("kill_switch", "on");
    const killed = await swingScan({
      ledger,
      config: CONFIG,
      recipes: [HOLD3],
      provider: fakeProvider(data),
      now: afterClose(day),
    });
    assert.equal(killed.alerts.length, 0);
    assert.ok(killed.skipped.length > 0);
    assert.ok(killed.skipped.every((s) => s.reasons.some((r) => /kill switch/.test(r))));
  } finally {
    ledger.close();
  }
  const ledger2 = new Ledger(":memory:");
  try {
    const data = market();
    data.set(
      "SPY",
      series(80, (i) => 200 - i),
    );
    const moody = await swingScan({
      ledger: ledger2,
      config: { ...CONFIG, regime: { symbol: "SPY", days: 50 } },
      recipes: [HOLD3],
      provider: fakeProvider(data),
      now: afterClose(lastDate(data)),
    });
    // No swing long at all while SPY is in a downtrend: held overnight, there is no day budget to cap it.
    assert.equal(moody.alerts.length, 0, "no swing long while SPY is in a downtrend");
    const turned = ledger2.proposals().filter((p) => p.side === "long");
    assert.ok(turned.length > 0, "the longs were found, then turned down");
    assert.ok(
      turned.every((p) =>
        ledger2.verdicts(p.id).some((v) => /no swing longs until the trend is up/.test(v.reason)),
      ),
    );
  } finally {
    ledger2.close();
  }
});

test("the swing record keeps its own book and drops UNPROVEN at 30 graded trades", () => {
  const recipes = [DAY, HOLD3, SHORT3];
  const row = (id: string, recipeId: string, side: "long" | "short", r: number) => ({
    proposal: { id, recipeId, side } as never,
    alerted: false,
    worst: { fill: 10, r } as Outcome,
    best: null,
  });
  const graded = [
    ...Array.from({ length: 30 }, (_, i) => row(`h${i}`, HOLD3.id, "long", 0.5)),
    row("s1", SHORT3.id, "short", -1),
    row("d1", DAY.id, "long", 2),
  ];
  const rows = swingRecord(recipes, graded, ["h0", "h1"]);
  assert.deepEqual(
    rows.map((r) => [r.holdDays, r.side, r.trades, r.alerted]),
    [
      [3, "long", 30, 2],
      [3, "short", 1, 0],
    ],
  );
  assert.match(
    swingLabel(rows[0]),
    /^SWING ALERT \(paper record at this hold: 30 trades, \+0\.50R a trade\)/,
  );
  assert.match(swingLabel(rows[1]), /UNPROVEN \(paper only: 1 of 30/);
  const text = swingRecordText(rows);
  assert.match(text, /never in the day-trade account/);
  assert.match(text, /3-session shorts: 1 graded, -1\.00R a trade; sent as alerts 0, none yet \(UNPROVEN\)/);
});

test("the morning list adds the market, mood, movers, earnings and open swings", async () => {
  const { morningContextLines } = await import("../src/flow/digest.ts");
  const lines = morningContextLines({
    market: [
      { symbol: "SPY", prevClose: 600, last: 603 },
      { symbol: "QQQ", prevClose: 500, last: 498 },
    ],
    regime: { symbol: "SPY", date: "2026-12-11", close: 600, average: 580, days: 200, trend: "up" },
    movers: [
      { symbol: "NVDA", prevClose: 100, last: 103.2 },
      { symbol: "AAPL", prevClose: 200, last: 200.5 },
      { symbol: "TSLA", prevClose: 400, last: 388 },
    ],
    earnings: [
      { symbol: "MSFT", time: "post-market" },
      { symbol: "AMD", time: "" },
    ],
    swings: [{ symbol: "AMD", side: "long", lastSession: "2026-12-16", dayLabel: "Wed, Dec 16" }],
  });
  assert.deepEqual(lines, [
    "MARKET (pre-market, may be delayed): SPY +0.5% at $603.00, QQQ -0.4% at $498.00.",
    "MOOD: SPY uptrend: longs first (the 200-day average $580.00, last $600.00).",
    "MOVERS (watch list, pre-market): NVDA +3.2%, TSLA -3.0%.",
    "EARNINGS TODAY: MSFT after the close, AMD.",
    "SWINGS OPEN (paper): AMD long, out by the close of Wed, Dec 16.",
  ]);
  assert.deepEqual(morningContextLines({}), []);
});
