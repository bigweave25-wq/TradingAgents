import assert from "node:assert/strict";
import { test } from "node:test";
import { voteLine } from "../src/agents/team.ts";
import {
  deputyOf,
  deskVotesText,
  type VoteScore,
  voteWeight,
  voteWeights,
  WEIGHT,
  weightedVotes,
  weightLines,
} from "../src/flow/debate.ts";
import { factorsOf } from "../src/report/tradeScore.ts";

const score = (seat: VoteScore["seat"], n: number, edge: number | null): VoteScore => ({
  seat,
  take: { n: Math.ceil(n / 2), avgR: edge === null ? null : 0.5 + edge / 2 },
  pass: { n: Math.floor(n / 2), avgR: edge === null ? null : 0.5 - edge / 2 },
  edge,
});

test("a seat earns weight by record, shrunk while it has few votes, and capped both ways", () => {
  assert.equal(voteWeight(score("dayLong", 0, null)), 1);
  const few = voteWeight(score("dayLong", 4, 1));
  const many = voteWeight(score("dayLong", 200, 1));
  assert.ok(few > 1 && few < many);
  assert.equal(voteWeight(score("dayLong", 1000, 5)), WEIGHT.max);
  assert.equal(voteWeight(score("dayShort", 1000, -5)), WEIGHT.min);
});

test("the deputy is the best earned weight with enough votes; none until someone earns it", () => {
  assert.equal(deputyOf([score("dayLong", 10, 2), score("week", 30, -0.2)]), null);
  const d = deputyOf([score("dayLong", 10, 3), score("week", 40, 0.6), score("twoDay", 60, 0.3)]);
  assert.equal(d?.seat, "week");
  assert.match(
    weightLines([score("week", 40, 0.6)])[0] ?? "",
    /DEPUTY: .*Helm, the Captain, keeps the final say/,
  );
});

test("weighted votes count weight times conviction", () => {
  const w = { dayLong: 2, dayShort: 0.5 };
  const v = weightedVotes(
    [
      { seat: "dayLong", vote: "take", conviction: 5 },
      { seat: "dayShort", vote: "pass", conviction: 5 },
    ],
    w,
  );
  assert.deepEqual(v, { take: 2, pass: 0.5 });
  assert.deepEqual(voteWeights([score("dayLong", 0, null)]), { dayLong: 1 });
});

test("the alert's tally shows the share weighted by record", () => {
  const line = voteLine(
    [
      { seat: "dayLong", proposalId: "p", vote: "take", conviction: 5, why: "clean break" },
      { seat: "week", proposalId: "p", vote: "pass", conviction: 5, why: "extended" },
    ],
    { proposalId: "p", owner: "dayLong" },
    { dayLong: 2, week: 0.5 },
  );
  assert.match(line ?? "", /1 take, 1 pass; 80% take, weighted by record/);
});

test("the score's agreement check counts weighted debate votes", () => {
  const p = {
    id: "p",
    runId: "r",
    recipeId: "x",
    agent: "rico",
    symbol: "AAA",
    side: "long" as const,
    basedOn: "2026-03-10",
    entryLow: 99,
    entryHigh: 101,
    stop: 97,
    target1: 108,
    target2: 112,
    atr: 2,
    lastClose: 100,
    avgVolume: 1e6,
    score: 1,
    why: "",
    shares: 1,
    status: "alerted" as const,
    createdAt: "",
  };
  const base = { ideas: [p], graded: [], verdicts: () => [] };
  assert.equal(factorsOf(p, base).agree, 0.5);
  assert.ok(factorsOf(p, { ...base, votes: () => ({ take: 3, pass: 0.5 }) }).agree > 0.7);
});

test("the weekly report carries the DESK VOTES board once any seat has a graded vote", () => {
  // No graded votes (no AI key, or nothing graded yet): the report stays short.
  assert.equal(deskVotesText([score("dayLong", 0, null), score("week", 0, null)]), null);
  const board = deskVotesText([score("dayLong", 0, null), score("week", 40, 0.6)]) ?? "";
  assert.match(board, /^DESK VOTES \(how each specialist's votes did\):/);
  assert.match(board, /no graded votes yet/);
  assert.match(board, /its votes were worth \+0\.60R a trade/);
  assert.match(board, /\nDEPUTY: .*\nVOTE WEIGHTS: /);
});
