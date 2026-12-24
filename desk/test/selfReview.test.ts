import assert from "node:assert/strict";
import { test } from "node:test";
import { Ledger } from "../src/core/db.ts";
import type { Recipe } from "../src/core/types.ts";
import { byDay, dayAverage, firstDays, lastDays } from "../src/flow/reviewDays.ts";
import { belowBest, isBenched, selfReview } from "../src/flow/selfReview.ts";
import { shiftDays } from "../src/lab/backtest.ts";
import { recipe } from "./helpers.ts";

let n = 0;
function graded(ledger: Ledger, r: Recipe, rs: number[]) {
  for (const value of rs) gradedDay(ledger, r, [value]);
}

/** One day's ideas, on symbols A0, A1, ... in the order given. */
function gradedDay(ledger: Ledger, r: Recipe, rs: number[]) {
  const day = shiftDays("2024-01-01", n++);
  for (const [i, value] of rs.entries()) {
    const symbol = `A${String(i).padStart(2, "0")}`;
    const id = `${day}:${symbol}:${r.id}`;
    ledger.addProposal(
      {
        id,
        runId: "r",
        recipeId: r.id,
        agent: "rico",
        symbol,
        side: r.genes.side,
        basedOn: day,
        entryLow: 10,
        entryHigh: 10.2,
        stop: 9.5,
        target1: 11.5,
        target2: 12,
        atr: 1,
        lastClose: 10,
        avgVolume: 1e7,
        score: 1,
        why: "w",
      },
      10,
      r.status === "champion" ? "alerted" : "shadow",
    );
    ledger.saveOutcome({
      proposalId: id,
      order: "worst",
      tradeDate: day,
      status: "close",
      fill: 10,
      exit: 10,
      r: value,
      pnl: 0,
    });
  }
}

test("a losing champion is benched, then reinstated once its recent record recovers", () => {
  const ledger = new Ledger(":memory:");
  const champ = recipe("champ");
  graded(ledger, champ, Array(19).fill(-0.3));
  assert.deepEqual(selfReview(ledger, [champ]), [], "under 20 graded ideas: no verdict yet");
  graded(ledger, champ, [-0.3]);
  const [benched] = selfReview(ledger, [champ]);
  assert.equal(benched?.action, "benched");
  assert.ok(isBenched(ledger, champ.id));
  assert.deepEqual(selfReview(ledger, [champ]), [], "said once");
  graded(ledger, champ, Array(20).fill(0.4));
  assert.equal(selfReview(ledger, [champ])[0]?.action, "reinstated");
  assert.equal(isBenched(ledger, champ.id), false);
});

test("a champion far below its backtest is flagged as drifting", () => {
  const ledger = new Ledger(":memory:");
  const champ = recipe("champ2");
  ledger.addTrial({
    recipeId: champ.id,
    genes: "{}",
    kind: "backtest",
    dateFrom: "2023-01-01",
    dateTo: "2023-12-31",
    symbols: "10",
    trades: 120,
    avgR: 0.6,
    totalR: 72,
    avgRBest: 0.8,
  });
  graded(
    ledger,
    champ,
    Array.from({ length: 20 }, (_, i) => (i % 2 ? 0.2 : 0)),
  );
  const notes = selfReview(ledger, [champ]);
  assert.deepEqual(
    notes.map((x) => x.action),
    ["drifting"],
  );
  assert.equal(isBenched(ledger, champ.id), false, "positive but below its backtest: flagged, not benched");
});

test("a strong challenger is suggested for promotion, never promoted", () => {
  const ledger = new Ledger(":memory:");
  const champ = recipe("c3");
  const challenger = recipe("ch3", { stopAtr: 1.2 }, "challenger");
  graded(ledger, champ, Array(30).fill(0.05));
  graded(
    ledger,
    challenger,
    Array.from({ length: 30 }, (_, i) => (i % 3 ? 0.5 : -0.2)),
  );
  const notes = selfReview(ledger, [champ, challenger]);
  assert.deepEqual(
    notes.map((x) => [x.name, x.action]),
    [["ch3", "suggest promotion"]],
  );
  assert.match(notes[0]?.reason ?? "", /The league decides/);
  assert.doesNotMatch(notes[0]?.reason ?? "", /desk\/recipes/, "no file to edit: the league promotes");
  assert.equal(challenger.status, "challenger");
  assert.deepEqual(selfReview(ledger, [champ, challenger]), [], "suggested once");
});

test("the kill rule benches a champion 8R below its best at once, before 20 graded ideas", () => {
  const ledger = new Ledger(":memory:");
  const champ = recipe("champ-kill");
  graded(ledger, champ, [2, 1, -3, -3]);
  assert.deepEqual(selfReview(ledger, [champ]), [], "6R below its best: not yet");
  graded(ledger, champ, [-2]);
  const [note] = selfReview(ledger, [champ]);
  assert.equal(note?.action, "benched");
  assert.match(note?.reason ?? "", /8.0R below its best/);
  assert.ok(isBenched(ledger, champ.id));
  assert.equal(belowBest([1, 2, -1, 0.5]), 0.5);
  assert.equal(belowBest([]), 0);
});

test("a champion benched by the kill rule isn't reinstated while it's still 8R down", () => {
  const ledger = new Ledger(":memory:");
  const champ = recipe("champ-hole");
  graded(ledger, champ, [10, -12]);
  assert.equal(selfReview(ledger, [champ])[0]?.action, "benched");
  // 20 small wins: the rolling average is positive, but it is still 10R below its best.
  graded(ledger, champ, Array(20).fill(0.1));
  assert.deepEqual(selfReview(ledger, [champ]), []);
  assert.ok(isBenched(ledger, champ.id));
  // Out of the hole: back on probation.
  graded(ledger, champ, Array(20).fill(0.4));
  assert.equal(selfReview(ledger, [champ])[0]?.action, "reinstated");
});

test("a busy day is judged whole, never by whichever symbols sort last", () => {
  // Five days of 30 ideas. Each day the early letters win 1R and the last 20 lose 0.2R: +0.2R a trade.
  const busy = [...Array(10).fill(1), ...Array(20).fill(-0.2)];
  const ledger = new Ledger(":memory:");
  const champ = recipe("champ-busy");
  for (let d = 0; d < 5; d++) gradedDay(ledger, champ, busy);
  assert.deepEqual(selfReview(ledger, [champ]), [], "the last 20 by the alphabet lose, the record does not");
  assert.equal(isBenched(ledger, champ.id), false);
});

test("no bench, reinstatement or probation verdict comes from fewer than five days", () => {
  const ledger = new Ledger(":memory:");
  const champ = recipe("champ-days");
  for (let d = 0; d < 4; d++) gradedDay(ledger, champ, Array(10).fill(-0.05));
  assert.deepEqual(selfReview(ledger, [champ]), [], "40 ideas, but only four days");
  gradedDay(ledger, champ, Array(10).fill(-0.05));
  const [note] = selfReview(ledger, [champ]);
  assert.equal(note?.action, "benched");
  assert.match(note?.reason ?? "", /last 50 graded ideas over 5 days average -0\.05R/);
  for (let d = 0; d < 3; d++) gradedDay(ledger, champ, Array(20).fill(0.1));
  assert.equal(selfReview(ledger, [champ])[0]?.action, "reinstated", "three of the last five days won");
  gradedDay(ledger, champ, Array(20).fill(0.1));
  assert.deepEqual(selfReview(ledger, [champ]), [], "twenty ideas from one day end no probation");
});

test("the kill rule reads the record at each day's end, not in the alphabet's order", () => {
  const ledger = new Ledger(":memory:");
  const champ = recipe("champ-order");
  // +10R then -9R within one day is a +1R day, not a 9R fall.
  gradedDay(ledger, champ, [10, -9]);
  assert.deepEqual(selfReview(ledger, [champ]), []);
  gradedDay(ledger, champ, [-4, -4.5]);
  assert.equal(selfReview(ledger, [champ])[0]?.action, "benched", "8.5R down over whole days");
});

test("review days: whole days, each counted once, with a floor on ideas and on days", () => {
  const days = byDay([
    { date: "2024-01-03", r: 1 },
    { date: "2024-01-01", r: -1 },
    { date: "2024-01-02", r: 0 },
    { date: "2024-01-03", r: 3 },
  ]);
  assert.deepEqual(
    days.map((d) => [d.date, d.rs.length]),
    [
      ["2024-01-01", 1],
      ["2024-01-02", 1],
      ["2024-01-03", 2],
    ],
  );
  assert.ok(Math.abs((dayAverage(days) ?? 0) - 1 / 3) < 1e-9, "(-1 + 0 + 2) / 3");
  assert.equal(dayAverage([]), null);
  assert.deepEqual(
    lastDays(days, 1, 2)?.map((d) => d.date),
    ["2024-01-02", "2024-01-03"],
  );
  assert.equal(lastDays(days, 5, 2), null, "too few ideas");
  assert.equal(lastDays(days, 1, 4), null, "too few days");
  assert.equal(firstDays(days, 3, 1)?.length, 3, "a day is never cut to land on the number");
});
