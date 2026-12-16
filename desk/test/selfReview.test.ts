import assert from "node:assert/strict";
import { test } from "node:test";
import { Ledger } from "../src/core/db.ts";
import type { Recipe } from "../src/core/types.ts";
import { belowBest, isBenched, selfReview } from "../src/flow/selfReview.ts";
import { shiftDays } from "../src/lab/backtest.ts";
import { recipe } from "./helpers.ts";

let n = 0;
function graded(ledger: Ledger, r: Recipe, rs: number[]) {
  for (const value of rs) {
    const day = shiftDays("2024-01-01", n++);
    const id = `${day}:ABC:${r.id}`;
    ledger.addProposal(
      {
        id,
        runId: "r",
        recipeId: r.id,
        agent: "rico",
        symbol: "ABC",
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
