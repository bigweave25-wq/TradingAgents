import assert from "node:assert/strict";
import { test } from "node:test";
import type { ProposalRow } from "../src/core/db.ts";
import type { Outcome } from "../src/core/types.ts";
import { reviewNote } from "../src/flow/scoring.ts";
import {
  calibration,
  DEFAULT_WEIGHTS,
  type Factors,
  factorsOf,
  fitWeights,
  outliers,
  postScore,
  preScore,
  reviewOf,
  statsOf,
} from "../src/report/tradeScore.ts";
import { bar } from "./helpers.ts";

const P: ProposalRow = {
  id: "p1",
  runId: "r1",
  recipeId: "rico-breakout",
  agent: "rico",
  symbol: "AAPL",
  side: "long",
  basedOn: "2026-03-10",
  entryLow: 99,
  entryHigh: 101,
  stop: 97,
  target1: 108,
  target2: 112,
  atr: 2,
  lastClose: 100,
  avgVolume: 1_000_000,
  score: 7,
  why: "Breakout",
  shares: 10,
  status: "alerted",
  createdAt: "2026-03-10T21:00:00Z",
};

const outcome = (o: Partial<Outcome>): Outcome => ({
  proposalId: "p1",
  order: "worst",
  tradeDate: "2026-03-11",
  status: "target1" as Outcome["status"],
  fill: 100,
  exit: 108,
  r: 2,
  pnl: 80,
  ...o,
});

const half: Factors = {
  setup: 0.5,
  track: 0.5,
  trend: 0.5,
  volume: 0.5,
  reward: 0.5,
  agree: 0.5,
  trust: 0.5,
};

test("the pre score is the weighted checks on 0-10 with two places", () => {
  assert.equal(preScore(half), 5);
  const all = { setup: 1, track: 1, trend: 1, volume: 1, reward: 1, agree: 1, trust: 1 };
  assert.equal(preScore(all), 10);
  const s = preScore({ ...half, setup: 0.93, trend: 1 });
  assert.equal(s, Math.round(s * 100) / 100);
  assert.ok(s > 5 && s < 10);
});

test("the checks use nothing from after the idea's day", () => {
  const later = { ...P, id: "late", basedOn: "2026-03-20", score: 99 };
  const graded = [
    {
      proposal: { ...P, id: "g-late", recipeId: "rico-breakout" },
      worst: outcome({ proposalId: "g-late", tradeDate: "2026-03-21", r: 3 }),
    },
  ];
  const f = factorsOf(P, {
    ideas: [P, later, { ...P, id: "low", score: 1 }],
    graded: graded as never,
    verdicts: () => [
      { proposalId: "p1", by: "risk", kind: "approve", reason: "" },
      { proposalId: "p1", by: "skeptic", kind: "veto", reason: "" },
    ],
  });
  // The later idea's big score and the later grade are ignored.
  assert.equal(f.setup, 0.75);
  assert.equal(f.track, 0.5);
  assert.equal(f.trust, 0.5);
  assert.equal(f.agree, 0.5);
  // Reward 8 vs risk 3: (2.67 - 1) / 2.
  assert.ok(Math.abs(f.reward - (8 / 3 - 1) / 2) < 1e-9);
});

test("the post score rewards the result, how much of the move was kept, and a calm path", () => {
  assert.equal(postScore(outcome({ fill: null, r: 0 })), null);
  const clean = postScore(outcome({ r: 2, mfeR: 2, maeR: 0 }));
  const messy = postScore(outcome({ r: 2, mfeR: 4, maeR: 0.9 }));
  const loss = postScore(outcome({ r: -1, exit: 97, mfeR: 0.2, maeR: 1 }));
  assert.ok(clean && messy && loss);
  assert.equal(clean.score, 10);
  assert.ok(messy.score < clean.score);
  assert.ok(loss.score < 2);
});

test("weights learn which checks picked winners, and stay near the defaults with few trades", () => {
  const samples = Array.from({ length: 200 }, (_, i) => {
    const trend = i % 2;
    return { f: { ...half, trend, volume: (i % 7) / 6 }, win: trend === 1 ? i % 5 !== 0 : i % 5 === 0 };
  });
  const w = fitWeights(samples);
  const sum = Object.values(w).reduce((a, b) => a + b, 0);
  assert.ok(Math.abs(sum - 1) < 1e-6);
  assert.ok(w.trend > DEFAULT_WEIGHTS.trend);
  const few = fitWeights(samples.slice(0, 4));
  assert.ok(Math.abs(few.setup - DEFAULT_WEIGHTS.setup) < 0.05);
});

test("calibration counts wins per score band", () => {
  const bands = calibration([
    { pre: 9.1, r: 1 },
    { pre: 8.5, r: -1 },
    { pre: 3, r: -1 },
  ]);
  const top = bands.at(-1);
  assert.ok(top);
  assert.equal(top.trades, 2);
  assert.equal(top.winRate, 0.5);
  assert.equal(
    bands.reduce((a, b) => a + b.trades, 0),
    3,
  );
});

test("stats give the median as well as the mean, and a trend once there are 20 trades", () => {
  const s = statsOf([3, -1, -1, 1, -1]);
  assert.equal(s.trades, 5);
  assert.equal(s.medianR, -1);
  assert.equal(s.meanR, 0.2);
  assert.equal(s.winRate, 0.4);
  assert.equal(s.best, 3);
  assert.equal(s.worst, -1);
  assert.equal(s.trend, null);
  const t = statsOf([...Array(10).fill(-1), ...Array(10).fill(1)]);
  assert.ok(t.trend !== null && t.trend > 0);
});

test("outliers are flagged both ways: a big miss and a big beat", () => {
  const few = outliers([
    { id: "a", pre: 9, post: 1 },
    { id: "b", pre: 2, post: 9.5 },
    { id: "c", pre: 6, post: 5 },
  ]);
  assert.equal(few.get("a"), "missed");
  assert.equal(few.get("b"), "beat");
  assert.equal(few.has("c"), false);
  const many = outliers([
    ...Array.from({ length: 12 }, (_, i) => ({ id: `n${i}`, pre: 6, post: 6 + (i % 3) * 0.3 - 0.3 })),
    { id: "bad", pre: 9, post: 0.5 },
  ]);
  assert.equal(many.get("bad"), "missed");
  assert.equal(many.size, 1);
});

test("a miss review explains the gap, the market and the checks, and suggests a rule for the lab", () => {
  const bars = [
    bar("2026-03-09", 99, 101, 98, 100),
    bar("2026-03-10", 100, 101, 99, 100),
    bar("2026-03-11", 95, 96, 92, 93),
  ];
  const spy = [bar("2026-03-10", 500, 501, 499, 500), bar("2026-03-11", 495, 496, 480, 482)];
  const r = reviewOf({
    p: P,
    kind: "missed",
    pre: 9.1,
    post: 0.8,
    factors: { ...half, setup: 0.95, trend: 1 },
    outcome: outcome({
      r: -1.6,
      exit: 95,
      fill: 100,
      status: "stop" as Outcome["status"],
      mfeR: 0,
      maeR: 2.5,
    }),
    verdicts: [{ proposalId: "p1", by: "skeptic", kind: "veto", reason: "Late in the move" }],
    bars,
    spy,
    catalysts: ["Earnings on 2026-03-11"],
    expectedR: 0.9,
  });
  assert.match(r.title, /missed/);
  assert.ok(r.path.some((l) => /ATR from the entry/.test(l)));
  assert.ok(r.path.some((l) => /worst -2\.50R/.test(l)));
  assert.ok(r.market && /SPY/.test(r.market));
  assert.deepEqual(r.news, ["Earnings on 2026-03-11"]);
  assert.ok(r.wrong.length > 0);
  assert.ok(r.agents.some((a) => /skeptic/i.test(a)));
  assert.ok(r.suggestion.rule.length > 0);
  const note = reviewNote(r);
  assert.match(note, /^🔍 <b>/);
  assert.match(note, /9\.10 before, 0\.80 after/);
  assert.match(note, /🧪 For the lab:/);
});

test("a beat review asks whether it could have been held longer", () => {
  const r = reviewOf({
    p: P,
    kind: "beat",
    pre: 3,
    post: 9.8,
    factors: { ...half, setup: 0.1, trend: 1 },
    outcome: outcome({ r: 2, mfeR: 5, maeR: 0.1 }),
    verdicts: [],
  });
  assert.match(r.title, /worked/);
  assert.match(reviewNote(r), /^🌟/);
  assert.match(`${r.suggestion.rule} ${r.suggestion.why}`, /target|trail/i);
});
