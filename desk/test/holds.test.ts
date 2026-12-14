import assert from "node:assert/strict";
import { test } from "node:test";
import type { GradedRow, ProposalRow } from "../src/core/db.ts";
import type { Outcome } from "../src/core/types.ts";
import { gradeDay, gradeHold } from "../src/engine/grade.ts";
import { holdBoard, holdBoardText, panelLine } from "../src/flow/panel.ts";
import { holdsOf } from "../src/flow/review.ts";
import { seasonSplit } from "../src/lab/backtest.ts";
import { bar, CONFIG, GENES, recipe } from "./helpers.ts";

// Long: entry 10.00-10.20, stop 9.50, risk 0.70 from the far end; targets 11.50 and 12.00.
const plan = {
  side: "long" as const,
  entryLow: 10,
  entryHigh: 10.2,
  stop: 9.5,
  target1: 11.5,
  target2: 12,
  shares: 100,
};
const costs = CONFIG.costs;

test("a one-session hold grades exactly like a day trade", () => {
  const day = bar("2024-03-04", 10.1, 11, 9.8, 10.6);
  for (const order of ["worst", "best"] as const)
    assert.deepEqual(gradeHold("p", plan, [day], costs, order, 1), gradeDay("p", plan, day, costs, order));
});

test("a swing hold rides past the first close to its targets", () => {
  const bars = [
    bar("2024-03-04", 10.1, 10.9, 9.8, 10.6),
    bar("2024-03-05", 10.6, 11.6, 10.4, 11.4),
    bar("2024-03-06", 11.4, 12.2, 11.2, 12.1),
  ];
  const day = gradeDay("p", plan, bars[0] as never, costs, "worst");
  assert.equal(day.status, "close");
  const swing = gradeHold("p", plan, bars, costs, "worst", 3);
  assert.equal(swing.status, "target2");
  assert.equal(swing.tradeDate, "2024-03-06");
  assert.ok(swing.r > day.r);
});

test("a gap through the stop overnight exits at the open, worse than the stop", () => {
  const bars = [bar("2024-03-04", 10.1, 10.5, 9.8, 10.0), bar("2024-03-05", 9.2, 9.4, 9.0, 9.1)];
  const o = gradeHold("p", plan, bars, costs, "worst", 2);
  assert.equal(o.status, "stop");
  assert.equal(o.exit, 9.2);
  assert.ok(o.r < -1, "worse than the planned 1R loss");
});

test("unfilled on the entry day stays unfilled, whatever the hold", () => {
  const bars = [bar("2024-03-04", 9.5, 9.9, 9.4, 9.8), bar("2024-03-05", 10.5, 12.5, 10.4, 12.2)];
  assert.equal(gradeHold("p", plan, bars, costs, "worst", 2).status, "no_fill");
});

test("holds are looked up by recipe, and unknown recipes are day trades", () => {
  const swing = recipe("swing", { holdDays: 3 });
  const holdOf = holdsOf([swing, recipe("day")]);
  assert.equal(holdOf(swing.id), 3);
  assert.equal(holdOf("nobody@x"), 1);
});

test("the seasonal split pools each quarter across years", () => {
  const o = (tradeDate: string, r: number): Outcome => ({
    proposalId: tradeDate,
    order: "worst",
    tradeDate,
    status: "close",
    fill: 10,
    exit: 10,
    r,
    pnl: 0,
  });
  assert.equal(seasonSplit([]), null);
  assert.equal(
    seasonSplit([o("2023-01-10", 1), o("2024-02-10", 0), o("2024-11-01", -0.5)]),
    "Jan-Mar +0.50R (2), Oct-Dec -0.50R (1)",
  );
});

const row = (id: string, recipeId: string, side: "long" | "short", symbol = "ABC") =>
  ({ id, recipeId, side, symbol, basedOn: "2024-03-01" }) as ProposalRow;

test("the panel counts the other strategies that flagged the same stock", () => {
  const me = row("1", "rico-breakout-long@aa", "long");
  const all = [
    me,
    row("2", "rico-breakout-long-hold3@bb", "long"),
    row("3", "rico-breakout-long-tight@cc", "long"),
    row("4", "rico-breakdown-short@dd", "short"),
    row("5", "rico-breakout-long-hold2@ee", "long", "XYZ"),
  ];
  assert.equal(
    panelLine(all, me),
    "PANEL: 2 other strategies agree (rico-breakout-long-hold3, rico-breakout-long-tight); 1 sees the other side (rico-breakdown-short).",
  );
  assert.equal(panelLine([me], me), "PANEL: no other strategy flagged it.");
});

test("the hold board compares day trades with swing holds on forward results", () => {
  const day = recipe("day");
  const swing = recipe("swing3", { holdDays: 3 });
  const g = (recipeId: string, r: number) =>
    ({ proposal: { recipeId }, worst: { fill: 10, r } }) as unknown as GradedRow;
  const rows = holdBoard([day, swing], [g(day.id, -0.2), g(day.id, 0.4), g(swing.id, 0.9)]);
  assert.deepEqual(
    rows.map((r) => [r.holdDays, r.trades, r.avgR === null ? null : Number(r.avgR.toFixed(2))]),
    [
      [1, 2, 0.1],
      [3, 1, 0.9],
    ],
  );
  assert.match(holdBoardText(rows), /3-session holds: \+0\.90R a trade over 1 trades/);
  assert.equal(GENES.holdDays, undefined, "the default recipe is a day trade");
});
