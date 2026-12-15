import assert from "node:assert/strict";
import { test } from "node:test";
import { zonedInstant } from "../src/core/calendar.ts";
import type { Proposal } from "../src/core/types.ts";
import { type GradePlan, gradeDay, gradeHold } from "../src/engine/grade.ts";
import { gradeMinutes, type MinuteBar } from "../src/engine/gradeMinutes.ts";
import { PaperAdapter } from "../src/exec/paper.ts";
import { buildTicket } from "../src/exec/ticket.ts";
import { bar, CONFIG } from "./helpers.ts";

const NO_COST = { slippageBps: 0, commissionPerShare: 0 };
const DAY = "2024-07-02";
const OUT_BY = zonedInstant(DAY, "13:45", "America/Denver");
// Pullback long: a buy limit at 100, stop 98, targets 104 and 106.
const PULL: GradePlan = {
  side: "long",
  entryLow: 100,
  entryHigh: 100,
  stop: 98,
  target1: 104,
  target2: 106,
  shares: 10,
  anchor: "pullback",
};
function minutes(rows: [number, number, number, number][]): MinuteBar[] {
  const start = zonedInstant(DAY, "09:30", "America/New_York").getTime();
  return rows.map(([open, high, low, close], i) => ({
    t: new Date(start + i * 60_000).toISOString(),
    open,
    high,
    low,
    close,
  }));
}

test("daily: a pullback filled at its limit gets no target in the worst case, only in the best", () => {
  // Opens 101, runs to 107, pulls back to 99.5, closes 100.5: the high may have come before the fill.
  const b = bar(DAY, 101, 107, 99.5, 100.5);
  const worst = gradeDay("p", PULL, b, NO_COST, "worst");
  assert.equal(worst.fill, 100);
  assert.equal(worst.status, "close");
  assert.equal(worst.exit, 100.5);
  const best = gradeDay("p", PULL, b, NO_COST, "best");
  assert.equal(best.status, "target2");
});

test("daily: a pullback that opens below its limit fills at the open and can reach a target", () => {
  const worst = gradeDay("p", PULL, bar(DAY, 99.5, 105, 99, 104.5), NO_COST, "worst");
  assert.equal(worst.fill, 99.5);
  assert.equal(worst.status, "target1");
});

test("minutes: a pullback waits for its limit and can't take a target in the fill minute", () => {
  const o = gradeMinutes(
    "p",
    PULL,
    minutes([
      [101, 105, 100.5, 104], // above the limit: no fill, and this run to 105 doesn't count
      [104, 104.5, 99.8, 100.2], // fills at 100 on the way down; its high came before the fill
      [100.2, 100.8, 100, 100.6],
    ]),
    OUT_BY,
    NO_COST,
  );
  assert.equal(o?.fill, 100);
  assert.equal(o?.status, "close");
  assert.equal(o?.exit, 100.6);
});

test("minutes: a pullback that opens through its stop is cancelled", () => {
  const o = gradeMinutes("p", PULL, minutes([[97.5, 98, 97, 97.8]]), OUT_BY, NO_COST);
  assert.equal(o?.status, "expired");
});

test("minutes: a time-exit plan has no targets and is out at the out-by time", () => {
  const plan: GradePlan = { ...PULL, anchor: undefined, entryHigh: 100.5, exit: "time" };
  const o = gradeMinutes(
    "p",
    plan,
    minutes([
      [100.2, 108, 100, 107],
      [107, 107.5, 106, 107.2],
    ]),
    OUT_BY,
    NO_COST,
  );
  assert.equal(o?.status, "close");
  assert.equal(o?.exit, 107.2);
});

test("a ticket carries the idea's plan, and paper settles it the same way the journal grades it", async () => {
  const idea: Proposal = {
    id: `2024-07-01:ABC:pull@x`,
    runId: "run",
    recipeId: "pull@x",
    agent: "rico",
    symbol: "ABC",
    side: "long",
    basedOn: "2024-07-01",
    entryLow: 100,
    entryHigh: 100,
    stop: 98,
    target1: 104,
    target2: 106,
    atr: 2,
    lastClose: 101,
    avgVolume: 2e6,
    score: 1,
    why: "test",
    anchor: "pullback",
  };
  const ticket = buildTicket(idea, 10, CONFIG, "2024-07-01T22:00:00.000Z");
  assert.deepEqual(ticket.plan, { anchor: "pullback" });
  assert.equal(buildTicket((({ anchor: _a, ...rest }) => rest)(idea), 10, CONFIG, "x").plan, undefined);
  const daily = [bar(DAY, 101, 107, 99.5, 100.5)];
  const settled = await new PaperAdapter(NO_COST, null, "America/Denver").settle(ticket, daily);
  assert.equal(settled?.fill, 100, "a limit at 100, not the open");
  assert.equal(settled?.status, "close", "worst case: no target before the fill");
});

test("a short held overnight pays borrow by the calendar day; a long and a day trade don't", () => {
  const short: GradePlan = {
    side: "short",
    entryLow: 100,
    entryHigh: 100,
    stop: 110,
    target1: 80,
    target2: 70,
    shares: 10,
    exit: "time",
  };
  const days = [bar("2024-07-01", 100, 100.5, 99.5, 100), bar("2024-07-02", 100, 100.5, 99.5, 100)];
  const costs = { ...NO_COST, borrowPctPerYear: 36.5 }; // 0.1% a day, to keep the sums round
  const held = gradeHold("p", short, days, costs, "worst", 2);
  assert.equal(held.pnl, -1, "one day at 0.1% of $100 on 10 shares");
  assert.equal(gradeHold("p", short, days, NO_COST, "worst", 2).pnl, 0);
  const long = gradeHold(
    "p",
    { ...short, side: "long", stop: 90, target1: 120, target2: 130 },
    days,
    costs,
    "worst",
    2,
  );
  assert.equal(long.pnl, 0);
  assert.equal(gradeHold("p", short, days.slice(0, 1), costs, "worst", 1).pnl, 0);
});
