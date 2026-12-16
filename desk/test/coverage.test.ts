import assert from "node:assert/strict";
import { test } from "node:test";
import { clockLabel, completedBars, dayLabel, newYorkNow, weekStart } from "../src/core/clock.ts";
import { Ledger } from "../src/core/db.ts";
import { fmtMoney, fmtPct, fmtR } from "../src/core/report.ts";
import type { Outcome, Proposal } from "../src/core/types.ts";
import { DataError } from "../src/data/provider.ts";
import { tauric } from "../src/data/tauric.ts";
import { atr, highestHigh, lowestLow, sma } from "../src/engine/indicators.ts";
import { formatAlert, NOT_YET_CHECKED } from "../src/flow/alert.ts";
import { gradeFor, MIN_GRADED, recipeRecord } from "../src/flow/record.ts";
import { bar, CONFIG } from "./helpers.ts";

test("clock: New York date and minutes across the UTC midnight and DST", () => {
  assert.deepEqual(newYorkNow(new Date("2026-07-01T03:30:00Z")), {
    date: "2026-06-30",
    minutes: 23 * 60 + 30,
  });
  assert.deepEqual(newYorkNow(new Date("2026-01-15T14:30:00Z")), {
    date: "2026-01-15",
    minutes: 9 * 60 + 30,
  });
});

test("clock: today's bar is dropped until 4:15 PM New York", () => {
  const bars = [bar("2026-07-01", 1, 1, 1, 1), bar("2026-07-02", 1, 1, 1, 1)];
  assert.equal(completedBars(bars, new Date("2026-07-02T19:00:00Z")).length, 1, "3 PM: still trading");
  assert.equal(completedBars(bars, new Date("2026-07-02T20:20:00Z")).length, 2, "4:20 PM: final");
  assert.equal(completedBars(bars, new Date("2026-07-03T14:00:00Z")).length, 2, "the next day");
});

test("clock: labels and the week's Monday", () => {
  assert.match(dayLabel("2026-11-27"), /Fri,? Nov 27/);
  assert.equal(clockLabel("13:45"), "1:45 PM");
  assert.equal(clockLabel("00:05"), "12:05 AM");
  assert.equal(clockLabel("12:00"), "12:00 PM");
  assert.equal(weekStart("2026-12-17"), "2026-12-14", "Thursday to Monday");
  assert.equal(weekStart("2026-12-14"), "2026-12-14", "a Monday is its own week");
  assert.equal(weekStart("2026-12-20"), "2026-12-14", "Sunday belongs to the week before");
});

test("report: R, percent and money formats", () => {
  assert.equal(fmtR(0.256), "+0.26R");
  assert.equal(fmtR(-1), "-1.00R");
  assert.equal(fmtR(null), "n/a");
  assert.equal(fmtPct(0.4567), "45.7%");
  assert.equal(fmtPct(null), "n/a");
  assert.equal(fmtMoney(-1234.5), "-$1,234.50");
  assert.equal(fmtMoney(0), "$0.00");
});

test("indicators: SMA, Wilder ATR, highs and lows", () => {
  assert.equal(sma([1, 2, 3, 4], 2), 3.5);
  assert.equal(sma([1], 2), null);
  assert.equal(sma([1, 2], 0), null);
  // Every bar 2 wide with no gaps: ATR is 2.
  const flat = Array.from({ length: 20 }, (_, i) => bar(`d${i}`, 100, 101, 99, 100));
  assert.equal(atr(flat, 14), 2);
  assert.equal(atr(flat.slice(0, 14), 14), null, "needs n + 1 bars");
  // A gap up counts from the prior close: true range 105 - 100 = 5.
  const gap = [...flat.slice(0, 15), bar("g", 104, 105, 103.5, 104)];
  assert.ok((atr(gap, 14) as number) > 2);
  const bars = [bar("a", 1, 5, 0.5, 2), bar("b", 2, 4, 1, 3), bar("c", 3, 6, 2, 4)];
  assert.equal(highestHigh(bars, 2), 6);
  assert.equal(lowestLow(bars, 2), 1);
  assert.equal(lowestLow(bars, 3), 0.5);
});

const prop = (id: string): Proposal => ({
  id,
  runId: "r",
  recipeId: "rec",
  agent: "rico",
  symbol: `S${id}`,
  side: "long",
  basedOn: "2026-03-10",
  entryLow: 100,
  entryHigh: 101,
  stop: 97,
  target1: 108,
  target2: 112,
  atr: 2,
  lastClose: 100,
  avgVolume: 1e6,
  score: 5,
  why: "test",
});

function withGraded(rs: number[]): Ledger {
  const ledger = new Ledger(":memory:");
  rs.forEach((r, i) => {
    const id = `p${i}`;
    ledger.addProposal(prop(id), 10, "alerted");
    ledger.addAlert({
      id: `al-${id}`,
      proposalId: id,
      shares: 10,
      riskDollars: 40,
      outBy: "13:45",
      text: "",
      createdAt: "2026-03-10T21:00:00Z",
    });
    ledger.saveOutcome({
      proposalId: id,
      order: "worst",
      tradeDate: "2026-03-11",
      status: r < 0 ? "stop" : "target1",
      fill: 100,
      exit: 100 + r * 4,
      r,
      pnl: r * 40,
    } as Outcome);
  });
  return ledger;
}

test("record: letter grades, unproven until 20 filled alerts, then confidence by grade", () => {
  assert.equal(gradeFor(0.3), "A");
  assert.equal(gradeFor(0.1), "B");
  assert.equal(gradeFor(0), "C");
  assert.equal(gradeFor(-0.1), "D");
  assert.deepEqual(recipeRecord(new Ledger(":memory:"), "rec"), {
    graded: 0,
    avgR: null,
    grade: null,
    confidence: "Unproven",
    lastTrial: null,
  });
  const few = recipeRecord(withGraded([1, -1, 0.5]), "rec");
  assert.equal(few.confidence, "Unproven");
  assert.equal(few.graded, 3);
  const many = recipeRecord(
    withGraded(Array.from({ length: MIN_GRADED }, (_, i) => (i % 2 ? 1 : -0.2))),
    "rec",
  );
  assert.equal(many.grade, "A");
  assert.equal(many.confidence, "High");
});

test("alert: the phone format names the trade, size, out-by time and paper-only", () => {
  const text = formatAlert(
    { ...prop("x"), symbol: "ABC" },
    { approved: true, shares: 10, riskDollars: 40 } as never,
    CONFIG,
    10_000,
    { graded: 0, avgR: null, grade: null, confidence: "Unproven", lastTrial: null },
    "Rico",
  );
  assert.match(text, /^DAY TRADE \(paper\) from Rico/);
  assert.match(text, /BUY ABC between \$100\.00 and \$101\.00/);
  assert.match(text, /STOP: sell everything if it trades at \$97\.00/);
  assert.match(text, /OUT BY: 1:45 PM MT/);
  assert.match(text, /SIZE: 10 shares = \$40\.00 at risk/);
  // A morning plan is what the IBKR bridge trades, on its paper account, when it runs.
  assert.match(
    text,
    /Paper only: the desk places no order\. If the IBKR bridge is running, it places this plan on an IBKR paper account\./,
  );
  assert.match(text, new RegExp(`NOT YET CHECKED: ${NOT_YET_CHECKED.join(", ").replace(/[()]/g, "\\$&")}`));
  const checked = formatAlert(
    { ...prop("y"), side: "short" },
    { approved: true, shares: 5, riskDollars: 20 } as never,
    CONFIG,
    10_000,
    { graded: 0, avgR: null, grade: null, confidence: "Unproven", lastTrial: null },
    "Rico",
    undefined,
    { market: "calm", spottedAt: "10:15" },
  );
  assert.match(checked, /^INTRADAY IDEA/);
  assert.match(checked, /SELL SHORT/);
  assert.doesNotMatch(checked, /Hank \(market mood\)/, "a check that ran drops off the list");
});

test("tauric: without a key it fails with a clear data error, before any network call", async () => {
  const saved = process.env.TAURIC_API_KEY;
  delete process.env.TAURIC_API_KEY;
  try {
    await assert.rejects(tauric.dailyBars("AAPL", "2024-01-01", "2024-01-31"), DataError);
  } finally {
    if (saved !== undefined) process.env.TAURIC_API_KEY = saved;
  }
});
