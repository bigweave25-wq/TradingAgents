import assert from "node:assert/strict";
import { test } from "node:test";
import { SCORE, type ScoreInput, scoreRow, TIERS } from "../src/lab/scoreboard.ts";
import { seeded } from "../src/lab/stats.ts";

// The numbers printed in the research write-up's worked examples (all rounded as printed there).
const BEST: ScoreInput = {
  n: 1510,
  months: 48,
  wfAvgR: 0.1991,
  tMonth: 2.1506,
  costR: 0.0599,
  maxDDR: 102.86,
  recentAvgR: 0.1185,
  recentN: 286,
  pMonth: 0.016,
  randomShare: 0,
  pBonferroni: 1,
  qFdr: 1,
  yearsPositive: 3,
  yearsTested: 4,
  crossPositive: 22,
  crossSiblings: 35,
  kind: "stock",
};

const LOSER: ScoreInput = {
  n: 35_080,
  months: 48,
  wfAvgR: -0.07,
  tMonth: -2.9,
  costR: 0.07,
  maxDDR: 2400,
  recentAvgR: -0.06,
  recentN: 10_722,
  pMonth: 1,
  randomShare: 1,
  pBonferroni: 1,
  qFdr: 1,
  yearsPositive: 0,
  yearsTested: 4,
  crossPositive: 0,
  crossSiblings: 37,
  kind: "stock",
};

test("worked example 1: the best row earns 76.3 points, is capped at 40, and is only promising", () => {
  const s = scoreRow(BEST);
  assert.equal(s.raw, 76.3);
  assert.equal(s.score, 40);
  assert.equal(s.tier, "promising");
  assert.equal(s.parts.wf, 14.34);
  assert.equal(s.parts.recent, 20);
  assert.equal(s.parts.mcP, 8);
  assert.equal(s.parts.mcRandom, 7);
  assert.equal(s.parts.mcCorrected, 0);
  assert.equal(s.parts.years, 4.29);
  assert.equal(s.parts.cross, 5.79);
  assert.equal(s.parts.drawdown, 4.87);
  assert.equal(s.parts.sample, 5);
  assert.equal(s.parts.cost, 6.99);
  assert.match(s.capReason ?? "", /multiple-testing/);
  assert.equal(s.confidence, "Low (hypothesis only)");
  assert.ok(Math.abs((s.avgR2xCosts ?? 0) - 0.1392) < 1e-9);
});

test("worked example 2: a clear loser earns only the sample-size points and is a reject", () => {
  const s = scoreRow(LOSER);
  assert.equal(s.raw, 5);
  assert.equal(s.score, 5);
  assert.equal(s.tier, "reject");
  assert.equal(s.parts.sample, 5);
  for (const [k, v] of Object.entries(s.parts)) if (k !== "sample") assert.equal(v, 0, k);
  assert.equal(s.confidence, "High that it loses");
});

test("the ten parts add to 100 and the caps are the two hard gates", () => {
  assert.equal(
    Object.values(SCORE.weights).reduce((a, b) => a + b, 0),
    100,
  );
  // Fails the recent-half check: capped at 40 whatever the raw points.
  const failedRecent = scoreRow({ ...BEST, recentAvgR: -0.1 });
  assert.ok(failedRecent.raw > 40 && failedRecent.score === 40);
  assert.equal(failedRecent.tier, "unproven");
  assert.equal(failedRecent.confidence, "Very low (failed the recent-half check)");
  // Too few unseen trades: capped at 20.
  const few = scoreRow({ ...BEST, n: 99 });
  assert.equal(few.score, 20);
  assert.equal(few.tier, "unproven");
  assert.equal(few.confidence, "None (too few trades)");
  assert.match(few.capReason ?? "", /too few trades/);
  assert.equal(scoreRow({ ...BEST, n: 100 }).score > 20, true, "a stock cell needs 100");
  // Crypto and futures cells need 50.
  assert.equal(scoreRow({ ...BEST, n: 49, kind: "other" }).score, 20);
  assert.ok(scoreRow({ ...BEST, n: 50, kind: "other" }).score > 20);
});

test("a small recent half earns partial credit, saturating at 30 trades, and passes the check only at 30 (stocks) or 15", () => {
  const pts = [3, 30, 300].map((recentN) => scoreRow({ ...BEST, recentN }).parts.recent);
  assert.deepEqual(pts, [2, 20, 20]);
  assert.equal(scoreRow({ ...BEST, recentN: 29 }).failsRecent, true);
  assert.equal(scoreRow({ ...BEST, recentN: 30 }).failsRecent, false);
  assert.equal(scoreRow({ ...BEST, recentN: 14, kind: "other", n: 200 }).failsRecent, true);
  assert.equal(scoreRow({ ...BEST, recentN: 15, kind: "other", n: 200 }).failsRecent, false);
});

test("with nothing corrected and no false-discovery pass, nothing is a champion-candidate", () => {
  const perfect: ScoreInput = { ...BEST, tMonth: 6, pMonth: 0, yearsPositive: 4, crossPositive: 35 };
  assert.notEqual(scoreRow({ ...perfect, pBonferroni: 1, qFdr: 1 }).tier, "champion-candidate");
  assert.notEqual(scoreRow({ ...perfect, pBonferroni: null, qFdr: null }).tier, "champion-candidate");
  // The bar itself: recent-half check and correction passed, raw at least 60.
  assert.equal(scoreRow({ ...perfect, pBonferroni: 0.01, qFdr: 0.02 }).tier, "champion-candidate");
  assert.equal(scoreRow({ ...perfect, pBonferroni: 1, qFdr: 0.1 }).tier, "champion-candidate");
  assert.notEqual(scoreRow({ ...perfect, pBonferroni: 1, qFdr: 0.11 }).tier, "champion-candidate");
});

test("missing numbers score zero for their part and never throw", () => {
  const s = scoreRow({
    n: 500,
    months: 12,
    wfAvgR: 0.2,
    tMonth: null,
    costR: null,
    maxDDR: null,
    recentAvgR: null,
    recentN: 0,
    pMonth: null,
    randomShare: null,
    pBonferroni: null,
    qFdr: null,
    yearsPositive: 0,
    yearsTested: 0,
    crossPositive: 0,
    crossSiblings: 0,
    kind: "other",
  });
  assert.equal(s.parts.wf, 0);
  assert.equal(s.parts.mcP, 0);
  assert.equal(s.parts.drawdown, 0);
  assert.equal(s.parts.years, 0);
  assert.equal(s.parts.cost, 10, "no cost known: nothing to erase the average");
  assert.ok(Number.isFinite(s.raw) && s.tier === "unproven");
  const nothing = scoreRow({ ...BEST, n: 0, wfAvgR: null, recentN: 0, recentAvgR: null, yearsTested: 0 });
  assert.ok(Number.isFinite(nothing.score));
});

test("a rule that doubling the costs would erase earns no cost points", () => {
  const s = scoreRow({ ...BEST, costR: 0.25 });
  assert.equal(s.parts.cost, 0);
  assert.ok((s.avgR2xCosts ?? 0) < 0);
});

test("property: the score never exceeds the raw points, stays in 0..100, and a champion-candidate passed both gates", () => {
  const rand = seeded(7);
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)] as T;
  const maybe = (x: number) => (rand() < 0.15 ? null : x);
  let champions = 0;
  for (let k = 0; k < 1000; k++) {
    const input: ScoreInput = {
      n: Math.floor(rand() * 2000),
      months: Math.floor(rand() * 30),
      wfAvgR: maybe(rand() * 1.2 - 0.4),
      tMonth: maybe(rand() * 8 - 3),
      costR: maybe(rand() * 0.3),
      maxDDR: maybe(rand() * 150),
      recentAvgR: maybe(rand() * 0.8 - 0.3),
      recentN: Math.floor(rand() * 400),
      pMonth: maybe(rand()),
      randomShare: maybe(rand()),
      pBonferroni: maybe(pick([0.001, 0.04, 0.2, 1])),
      qFdr: maybe(pick([0.02, 0.1, 0.5, 1])),
      yearsPositive: 0,
      yearsTested: 0,
      crossPositive: 0,
      crossSiblings: Math.floor(rand() * 40),
      kind: pick(["stock", "other"] as const),
    };
    input.yearsTested = Math.floor(rand() * 6);
    input.yearsPositive = Math.floor(rand() * (input.yearsTested + 1));
    input.crossPositive = Math.floor(rand() * (input.crossSiblings + 1));
    const s = scoreRow(input);
    assert.ok(s.score <= s.raw + 1e-9, `score ${s.score} above raw ${s.raw}`);
    assert.ok(s.score >= 0 && s.score <= 100);
    assert.ok(TIERS.includes(s.tier));
    if (s.tier === "champion-candidate") {
      champions++;
      assert.ok(!s.failsRecent && !s.failsMultipleTesting && !s.insufficient && s.raw >= 60);
      assert.ok(input.n >= 60 && input.months >= 6, "a champion-candidate has 60+ trades over 6+ months");
    }
    if (s.insufficient) assert.ok(s.score <= SCORE.capInsufficient);
    else if (s.failsRecent || s.failsMultipleTesting) assert.ok(s.score <= SCORE.capUnproven);
  }
  assert.ok(champions > 0, "the generator reaches the top tier, so the property is not vacuous");
});

test("a champion-candidate needs 60 trades over 6 months even where the other gates are met", () => {
  const perfect: ScoreInput = {
    ...BEST,
    n: 100,
    months: 8,
    tMonth: 6,
    pMonth: 0,
    yearsPositive: 4,
    crossPositive: 35,
    pBonferroni: 0.01,
    qFdr: 0.02,
  };
  assert.equal(scoreRow(perfect).tier, "champion-candidate");
  assert.notEqual(scoreRow({ ...perfect, months: 5 }).tier, "champion-candidate", "five months");
  assert.notEqual(scoreRow({ ...perfect, n: 59, kind: "other" }).tier, "champion-candidate", "59 trades");
});

test("a reject needs a real record: 30 trades over 3 months, not a short bad run", () => {
  const losing: ScoreInput = { ...LOSER, n: 30, months: 3, recentN: 15 };
  assert.equal(scoreRow(losing).tier, "reject");
  assert.equal(scoreRow({ ...losing, n: 29 }).tier, "unproven");
  assert.equal(scoreRow({ ...losing, months: 2 }).tier, "unproven");
});

test("confidence depends on how much record there is: a short champion-candidate is never Moderate", () => {
  const champ: ScoreInput = {
    ...BEST,
    n: 100,
    months: 8,
    tMonth: 6,
    pMonth: 0,
    yearsPositive: 4,
    crossPositive: 35,
    pBonferroni: 0.01,
    qFdr: 0.02,
  };
  assert.equal(scoreRow(champ).tier, "champion-candidate");
  assert.equal(scoreRow(champ).confidence, "Low (a short record)");
  assert.equal(scoreRow({ ...champ, n: 300, months: 14 }).confidence, "Moderate");
  assert.equal(scoreRow({ ...champ, n: 300, months: 8 }).confidence, "Low (a short record)");
  const short = scoreRow({ ...LOSER, n: 30, months: 3, recentN: 15, tMonth: -5 });
  assert.equal(
    short.confidence,
    "Low (a short record) that it loses",
    "a big t on a short record is not High",
  );
});

test("the score is deterministic: the same row gives the same answer", () => {
  assert.deepEqual(scoreRow(BEST), scoreRow({ ...BEST }));
});
