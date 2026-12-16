import assert from "node:assert/strict";
import { test } from "node:test";
import { SCORE, type ScoreInput, scoreRow, TIERS } from "../src/lab/scoreboard.ts";
import { seeded } from "../src/lab/stats.ts";

// The numbers printed in the research write-up's worked examples (all rounded as printed there).
const BEST: ScoreInput = {
  n: 1510,
  wfAvgR: 0.1991,
  tMonth: 2.1506,
  excessR: 0.1597,
  costR: 0.0599,
  maxDDR: 102.86,
  lockAvgR: 0.1185,
  lockN: 286,
  lockExcessR: 0.05,
  bootstrapP: 0.016,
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
  wfAvgR: -0.07,
  tMonth: -2.9,
  excessR: 0,
  costR: 0.07,
  maxDDR: 2400,
  lockAvgR: -0.06,
  lockN: 10_722,
  lockExcessR: -0.01,
  bootstrapP: 1,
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
  assert.equal(s.parts.lock, 20);
  assert.equal(s.parts.mcBoot, 8);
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
  // Fails the lock box: capped at 40 whatever the raw points.
  const failedLock = scoreRow({ ...BEST, lockAvgR: -0.1 });
  assert.ok(failedLock.raw > 40 && failedLock.score === 40);
  assert.equal(failedLock.tier, "unproven");
  assert.equal(failedLock.confidence, "Very low (failed the lock box)");
  // Too few unseen trades: capped at 20.
  const few = scoreRow({ ...BEST, n: 99 });
  assert.equal(few.score, 20);
  assert.equal(few.tier, "unproven");
  assert.equal(few.confidence, "None (too few trades)");
  assert.match(few.capReason ?? "", /too few unseen trades/);
  // Other asset slices need 15.
  assert.equal(scoreRow({ ...BEST, n: 14, kind: "other" }).score, 20);
  assert.ok(scoreRow({ ...BEST, n: 15, kind: "other" }).score > 20);
});

test("small lock boxes earn partial credit, saturating at 30 trades", () => {
  const pts = [3, 30, 300].map((lockN) => scoreRow({ ...BEST, lockN }).parts.lock);
  assert.deepEqual(pts, [2, 20, 20]);
  // Half credit when the lock box does not beat random entries.
  assert.equal(scoreRow({ ...BEST, lockExcessR: -0.01 }).parts.lock, 10);
});

test("with nothing corrected and no false-discovery pass, nothing is a champion-candidate", () => {
  const perfect: ScoreInput = { ...BEST, tMonth: 6, bootstrapP: 0, yearsPositive: 4, crossPositive: 35 };
  assert.notEqual(scoreRow({ ...perfect, pBonferroni: 1, qFdr: 1 }).tier, "champion-candidate");
  assert.notEqual(scoreRow({ ...perfect, pBonferroni: null, qFdr: null }).tier, "champion-candidate");
  // The bar itself: lock box and correction passed, raw at least 60.
  assert.equal(scoreRow({ ...perfect, pBonferroni: 0.01, qFdr: 0.02 }).tier, "champion-candidate");
  assert.equal(scoreRow({ ...perfect, pBonferroni: 1, qFdr: 0.1 }).tier, "champion-candidate");
  assert.notEqual(scoreRow({ ...perfect, pBonferroni: 1, qFdr: 0.11 }).tier, "champion-candidate");
});

test("missing numbers score zero for their part and never throw", () => {
  const s = scoreRow({
    n: 500,
    wfAvgR: 0.2,
    tMonth: null,
    excessR: null,
    costR: null,
    maxDDR: null,
    lockAvgR: null,
    lockN: 0,
    lockExcessR: null,
    bootstrapP: null,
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
  assert.equal(s.parts.mcBoot, 0);
  assert.equal(s.parts.drawdown, 0);
  assert.equal(s.parts.years, 0);
  assert.equal(s.parts.cost, 10, "no cost known: nothing to erase the average");
  assert.ok(Number.isFinite(s.raw) && s.tier === "unproven");
  const nothing = scoreRow({ ...BEST, n: 0, wfAvgR: null, lockN: 0, lockAvgR: null, yearsTested: 0 });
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
      wfAvgR: maybe(rand() * 1.2 - 0.4),
      tMonth: maybe(rand() * 8 - 3),
      excessR: maybe(rand() * 0.8 - 0.3),
      costR: maybe(rand() * 0.3),
      maxDDR: maybe(rand() * 150),
      lockAvgR: maybe(rand() * 0.8 - 0.3),
      lockN: Math.floor(rand() * 400),
      lockExcessR: maybe(rand() * 0.6 - 0.3),
      bootstrapP: maybe(rand()),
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
      assert.ok(!s.failsLock && !s.failsMultipleTesting && !s.insufficient && s.raw >= 60);
    }
    if (s.insufficient) assert.ok(s.score <= SCORE.capInsufficient);
    else if (s.failsLock || s.failsMultipleTesting) assert.ok(s.score <= SCORE.capUnproven);
  }
  assert.ok(champions > 0, "the generator reaches the top tier, so the property is not vacuous");
});

test("the score is deterministic: the same row gives the same answer", () => {
  assert.deepEqual(scoreRow(BEST), scoreRow({ ...BEST }));
});
