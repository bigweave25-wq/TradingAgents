import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { Ledger } from "../src/core/db.ts";
import type { Outcome, Proposal } from "../src/core/types.ts";
import {
  currentWeights,
  preFor,
  previewPre,
  refitIfDue,
  refitLine,
  scoreGraded,
  scoreIsRough,
} from "../src/flow/scoring.ts";
import { plainLine } from "../src/notify/plain.ts";
import { journalFeed } from "../src/report/journal.ts";
import { DEFAULT_WEIGHTS, SCORE } from "../src/report/tradeScore.ts";
import { CONFIG } from "./helpers.ts";

const prop = (id: string, symbol: string): Proposal => ({
  id,
  runId: "r",
  recipeId: "rico-breakout",
  agent: "rico",
  symbol,
  side: "long",
  basedOn: "2026-03-10",
  entryLow: 99,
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

const out = (id: string, r: number, mfeR: number, maeR: number): Outcome =>
  ({
    proposalId: id,
    order: "worst",
    tradeDate: "2026-03-11",
    status: r < 0 ? "stop" : "target1",
    fill: 100,
    exit: 100 + r * 3,
    r,
    pnl: r * 30,
    mfeR,
    maeR,
  }) as Outcome;

function seeded(): Ledger {
  const ledger = new Ledger(":memory:");
  for (const [id, sym] of [
    ["a", "AAA"],
    ["b", "BBB"],
    ["c", "CCC"],
  ] as const) {
    ledger.addProposal(prop(id, sym), 10, "alerted");
    ledger.addAlert({
      id: `al-${id}`,
      proposalId: id,
      shares: 10,
      riskDollars: 30,
      outBy: "13:45",
      text: "",
      createdAt: "2026-03-10T21:00:00Z",
    });
  }
  ledger.saveOutcome(out("a", -1, 0, -1));
  ledger.saveOutcome(out("b", 0.4, 0.8, -0.3));
  ledger.saveOutcome(out("c", 2, 2.2, -0.1));
  return ledger;
}

test("an idea keeps the score it was first given", () => {
  const ledger = seeded();
  const p = ledger.proposal("a");
  assert.ok(p);
  const first = preFor(ledger, CONFIG, p, null);
  ledger.addProposal({ ...prop("z", "ZZZ"), score: 99 }, 10, "alerted");
  assert.equal(preFor(ledger, CONFIG, p, null), first);
  assert.equal(ledger.scoreOf("a")?.backfilled, false);
});

test("the top pick is ranked with a score that is not kept, so the debate's votes still count", () => {
  const ledger = seeded();
  const p = ledger.proposal("a");
  assert.ok(p);
  const peek = previewPre(ledger, CONFIG, p, null);
  assert.equal(ledger.scoreOf("a"), null, "ranking keeps nothing");
  assert.equal(preFor(ledger, CONFIG, p, null), peek);
  assert.equal(ledger.scoreOf("a")?.pre, peek);
  // The morning list ranks with the preview; the score is kept only after the debate.
  const cli = readFileSync(new URL("../src/cli.ts", import.meta.url), "utf8");
  assert.match(cli, /const scoreOf = \(p: ProposalRow\) => previewPre\(/);
  assert.match(cli, /withDebate\([\s\S]{0,200}?preFor\(ledger, config, p, spy\)/);
});

test("grading adds post scores, reviews each outlier once, and feeds the journal", async () => {
  const ledger = seeded();
  // A high score that lost: the kind of miss Ryan wants explained.
  ledger.savePre("a", 9.4, { setup: 1 }, DEFAULT_WEIGHTS);
  const first = await scoreGraded(ledger, CONFIG, null, async () => null);
  assert.equal(first.length, 1);
  assert.equal(first[0]?.proposalId, "a");
  assert.equal(first[0]?.kind, "missed");
  assert.equal((await scoreGraded(ledger, CONFIG, null, async () => null)).length, 0);
  assert.ok(ledger.scoreOf("b")?.post !== null);
  assert.equal(ledger.scoreOf("b")?.backfilled, true);

  const feed = journalFeed(ledger, DEFAULT_WEIGHTS, null);
  assert.equal(feed.rough, true);
  assert.equal(feed.entries.length, 3);
  const a = feed.entries.find((e) => e.id === "a");
  assert.equal(a?.outlier, "missed");
  assert.equal(a?.pre, 9.4);
  assert.equal(feed.reviews.length, 1);
  assert.equal(feed.lessons.length, 1);
  assert.equal(feed.stats.strategies[0]?.trades, 3);
  assert.equal(
    feed.calibration.reduce((n, b) => n + b.trades, 0),
    3,
  );
  // Public file: none of the words the privacy tests block.
  assert.doesNotMatch(JSON.stringify(feed), /dentist|passed|paper traded/i);
});

test("the plain alert line shows a fractional score to two places", () => {
  const line = plainLine(prop("x", "XYZ"), 9.5);
  assert.match(line, /9\.50\/10/);
});

test("no refit, and no 'refitted' date, until enough filled trades are graded", () => {
  const ledger = seeded();
  for (const id of ["a", "b", "c"]) {
    const p = ledger.proposal(id);
    assert.ok(p);
    preFor(ledger, CONFIG, p, null);
  }
  assert.equal(refitIfDue(ledger, "2026-03-20"), null);
  assert.equal(currentWeights(ledger).fittedOn, "");
  // The app's wording matches the real threshold.
  const app = readFileSync(new URL("../app/app.js", import.meta.url), "utf8");
  assert.match(app, new RegExp(`once ${SCORE.minFit} filled trades are graded`));
});

test("the rough label and the journal's Waiting filter leave never-filled ideas out", () => {
  const ledger = new Ledger(":memory:");
  for (let i = 0; i < SCORE.roughUntil; i++) {
    const id = `n${i}`;
    ledger.addProposal(prop(id, `N${i}`), 10, "alerted");
    ledger.saveOutcome({ ...out(id, 0, 0, 0), status: "no_fill", fill: null, exit: null } as Outcome);
  }
  // Fifty graded, none filled: still rough.
  assert.equal(scoreIsRough(ledger), true);
  assert.equal(journalFeed(ledger, DEFAULT_WEIGHTS, null).rough, true);
  const app = readFileSync(new URL("../app/app.js", import.meta.url), "utf8");
  assert.match(app, /f === "waiting"\) return e\.status === "Waiting"/);
});

/**
 * A ledger of `n` filled, alerted, graded trades with saved pre scores, oldest first.
 * `winOf(i, trend, volume)` says whether trade i won, given its trend and volume checks (each 0 or 1), so a test can make a check
 * predict winners in some stretches of the record and losers in others.
 */
function refitLedger(n: number, winOf: (i: number, trend: number, volume: number) => boolean): Ledger {
  const ledger = new Ledger(":memory:");
  const neutral = { setup: 0.5, track: 0.5, trend: 0.5, volume: 0.5, reward: 0.5, agree: 0.5, trust: 0.5 };
  for (let i = 0; i < n; i++) {
    const id = `t${String(i).padStart(3, "0")}`;
    const trend = i % 2;
    const volume = Math.floor(i / 2) % 2;
    ledger.addProposal(prop(id, `S${i}`), 10, "alerted");
    ledger.addAlert({
      id: `al-${id}`,
      proposalId: id,
      shares: 10,
      riskDollars: 30,
      outBy: "13:45",
      text: "",
      createdAt: "2026-03-10T21:00:00Z",
    });
    ledger.saveOutcome(out(id, winOf(i, trend, volume) ? 1 : -1, 1, -1));
    ledger.savePre(id, 5, { ...neutral, trend, volume }, DEFAULT_WEIGHTS);
  }
  return ledger;
}

test("a refit is used only when it ranks the newest trades, which it never saw, better than the weights in use", () => {
  // Volume picks winners all the way through, trend doesn't, and the starting weights lean on trend more:
  // the trial fit learns to lean on volume, and the newest trades agree.
  const steady = refitLedger(80, (i, _trend, volume) => (volume === 1 ? i % 7 !== 0 : i % 7 === 0));
  const kept = refitIfDue(steady, "2026-03-20");
  assert.ok(kept?.check);
  assert.equal(kept.check.adopted, true);
  assert.equal(kept.check.testTrades, 20);
  assert.ok((kept.check.trialScore ?? 0) > (kept.check.currentScore ?? 1));
  assert.equal(currentWeights(steady).fittedOn, "2026-03-20");
  assert.ok(currentWeights(steady).weights.volume > DEFAULT_WEIGHTS.volume);
  assert.match(refitLine(kept), /refitted on 80 graded trades/);
});

test("a refit that only fits its own trades is not used, and the next try waits a month", () => {
  // Volume picked winners in the older trades and losers in the newest quarter: an in-sample fit would
  // raise its weight, and the held-out check catches that.
  const flipped = refitLedger(80, (i, _trend, volume) => (i < 60 ? volume === 1 : volume === 0));
  const before = currentWeights(flipped);
  const tried = refitIfDue(flipped, "2026-03-20");
  assert.ok(tried?.check);
  assert.equal(tried.check.adopted, false);
  assert.deepEqual(currentWeights(flipped).weights, before.weights, "the weights in use stay");
  assert.equal(currentWeights(flipped).fittedOn, "", "nothing claims a refit");
  assert.equal(currentWeights(flipped).check?.on, "2026-03-20");
  assert.match(refitLine(tried), /refit not used/);
  // The check counts as this month's try: no second look until SCORE.refitDays have passed.
  assert.equal(refitIfDue(flipped, "2026-04-01"), null);
  assert.ok(refitIfDue(flipped, "2026-04-20"));
});
