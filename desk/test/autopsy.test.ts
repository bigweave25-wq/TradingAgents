import assert from "node:assert/strict";
import { test } from "node:test";
import { type GradedRow, Ledger } from "../src/core/db.ts";
import type { Outcome, Proposal } from "../src/core/types.ts";
import { type GradePlan, gradeDay, gradeHold } from "../src/engine/grade.ts";
import { AUTOPSY, autopsy, autopsyLine } from "../src/lab/autopsy.ts";
import { bar } from "./helpers.ts";

const NO_COST = { slippageBps: 0, commissionPerShare: 0 };
// Enter 100 to 100.5, stop 98.5: risk 2 from the far end.
const LONG: GradePlan = {
  side: "long",
  entryLow: 100,
  entryHigh: 100.5,
  stop: 98.5,
  target1: 104.5,
  target2: 106.5,
  shares: 10,
};

test("each grade records how far price went for and against the trade, in R", () => {
  const o = gradeDay("p", LONG, bar("d", 100.3, 103, 99.3, 102), NO_COST);
  assert.equal(o.mfeR, 1.35);
  assert.equal(o.maeR, 0.5);
  const stopped = gradeDay("p", LONG, bar("d", 100.3, 103, 97, 98), NO_COST);
  assert.equal(stopped.status, "stop");
  assert.equal(stopped.maeR, 0.9, "nothing past the stop counts");
  assert.equal(
    gradeDay("p", LONG, bar("d", 99, 99.9, 98, 99), NO_COST).mfeR,
    undefined,
    "no fill, no autopsy",
  );
});

test("half size on a gapper halves the R and the dollars, only when it opened inside the range past its near end", () => {
  const b = bar("d", 100.4, 101, 100.2, 100.8);
  const full = gradeDay("p", LONG, b, NO_COST);
  const half = gradeDay("p", { ...LONG, gapHalf: true }, b, NO_COST);
  assert.equal(half.r, full.r / 2);
  assert.equal(half.pnl, full.pnl / 2);
  // Opened below the range and rose into it: no gap, full size.
  const below = bar("d", 99.8, 101, 99.5, 100.8);
  assert.equal(
    gradeDay("p", { ...LONG, gapHalf: true }, below, NO_COST).r,
    gradeDay("p", LONG, below, NO_COST).r,
  );
  // Past the far end the trade is skipped, half size or not.
  assert.equal(
    gradeDay("p", { ...LONG, gapHalf: true }, bar("d", 101, 102, 100.8, 101.5), NO_COST).status,
    "expired",
  );
});

test("a break-even stop moves to the entry after a session that went +1R, from the next session on", () => {
  const days = [
    bar("1", 100.3, 102.5, 100, 102),
    bar("2", 101, 101.5, 99, 99.5),
    bar("3", 99.5, 100, 99, 99.2),
  ];
  const plain = gradeHold("p", LONG, days, NO_COST, "worst", 3);
  const be = gradeHold("p", { ...LONG, breakEvenR: 1 }, days, NO_COST, "worst", 3);
  assert.equal(plain.status, "close");
  assert.ok(plain.r < 0);
  assert.equal(be.status, "stop");
  assert.equal(be.r, 0);
  assert.equal(be.tradeDate, "2");
});

const row = (recipeId: string, r: number, mfeR: number, maeR: number): GradedRow =>
  ({
    proposal: { recipeId },
    alerted: true,
    worst: {
      proposalId: "x",
      order: "worst",
      tradeDate: "d",
      status: "close",
      fill: 1,
      exit: 1,
      r,
      pnl: 0,
      mfeR,
      maeR,
    },
    best: null,
  }) as unknown as GradedRow;

test("the autopsy sums up each recipe's exits, once it has enough trades", () => {
  const rows = [
    ...Array.from({ length: 6 }, () => row("a", 1, 2, 0.5)),
    ...Array.from({ length: 4 }, () => row("a", -1, 1.2, 1)),
    ...Array.from({ length: AUTOPSY.minTrades - 1 }, () => row("b", 1, 1, 0)),
  ];
  const [a, ...rest] = autopsy(rows);
  assert.equal(rest.length, 0, "too few trades for b");
  assert.equal(a?.trades, 10);
  assert.equal(a?.avgR, 0.2);
  assert.equal(a?.avgMfeR, 1.68);
  assert.equal(a?.gaveBack, 1, "every loser had been +1R first");
  assert.equal(a?.capture, 0.12);
  assert.match(autopsyLine(a as NonNullable<typeof a>, "Rule A"), /Rule A: 10 trades.*kept 12%/);
});

test("the ledger keeps the autopsy and the new exit settings", () => {
  const ledger = new Ledger(":memory:");
  const p: Proposal = {
    id: "p1",
    runId: "r",
    recipeId: "rec",
    agent: "a",
    symbol: "AAA",
    side: "long",
    basedOn: "2024-01-02",
    entryLow: 100,
    entryHigh: 100.5,
    stop: 98.5,
    target1: 104.5,
    target2: 106.5,
    atr: 1,
    lastClose: 100,
    avgVolume: 1e6,
    score: 1,
    why: "test",
    breakEvenR: 1,
    gapHalf: true,
  };
  ledger.addProposal(p, 10, "alerted");
  const o: Outcome = { ...gradeDay("p1", LONG, bar("2024-01-03", 100.3, 103, 99.3, 102), NO_COST) };
  ledger.saveOutcome(o);
  const [g] = ledger.graded();
  assert.equal(g?.worst.mfeR, 1.35);
  assert.equal(g?.worst.maeR, 0.5);
  assert.equal(g?.proposal.breakEvenR, 1);
  assert.equal(g?.proposal.gapHalf, true);
});
