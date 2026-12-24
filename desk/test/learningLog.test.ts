import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { Ledger } from "../src/core/db.ts";
import type { Recipe } from "../src/core/types.ts";
import { probations } from "../src/flow/probation.ts";
import { REVIEW_DAYS } from "../src/flow/reviewDays.ts";
import { isBenched, KILL_DRAWDOWN_R, REVIEW_WINDOW, selfReview } from "../src/flow/selfReview.ts";
import { shiftDays } from "../src/lab/backtest.ts";
import {
  type LearningEntry,
  LOG_MAX,
  learnedLines,
  learningLog,
  logLearning,
  waitingLines,
} from "../src/report/learningLog.ts";
import { lessonsHtml } from "../src/report/lessons.ts";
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

const MILESTONES = {
  reviewWindow: REVIEW_WINDOW,
  reviewDays: REVIEW_DAYS,
  killR: KILL_DRAWDOWN_R,
  forwardMin: 20,
  probationIdeas: 10,
};

test("the log keeps each call once, oldest first, and only the newest LOG_MAX", () => {
  const ledger = new Ledger(":memory:");
  const e: LearningEntry = { on: "2026-12-21", kind: "benched", subject: "Breakout long", text: "x" };
  logLearning(ledger, [e, e]);
  logLearning(ledger, [e]);
  assert.equal(learningLog(ledger).length, 1, "the same call on the same day is kept once");
  logLearning(ledger, [
    { ...e, on: "2026-12-22" },
    { ...e, text: "   " },
  ]);
  assert.equal(learningLog(ledger).length, 2, "an empty line is dropped");
  logLearning(
    ledger,
    Array.from({ length: LOG_MAX + 5 }, (_, i) => ({ ...e, text: `call ${i}` })),
  );
  const all = learningLog(ledger);
  assert.equal(all.length, LOG_MAX);
  assert.equal(all.at(-1)?.text, `call ${LOG_MAX + 4}`);
});

test("a bench and a return from the self-review land in the log with the day they were made", () => {
  const ledger = new Ledger(":memory:");
  const champ = recipe("logchamp");
  graded(ledger, champ, Array(REVIEW_WINDOW).fill(-0.3));
  selfReview(ledger, [champ], new Date("2026-12-18T12:00:00Z"));
  assert.ok(isBenched(ledger, champ.id));
  graded(ledger, champ, Array(REVIEW_WINDOW).fill(0.4));
  selfReview(ledger, [champ], new Date("2026-12-22T12:00:00Z"));
  const log = learningLog(ledger);
  const calls = log.map((x) => [x.on, x.kind, x.subject]);
  assert.deepEqual(calls, [
    ["2026-12-18", "benched", champ.name],
    ["2026-12-22", "reinstated", champ.name],
  ]);
  assert.match(log[0]?.text ?? "", /last 20 graded ideas over 20 days average -0\.30R/);
  // Running the review again changes nothing and logs nothing twice.
  selfReview(ledger, [champ], new Date("2026-12-22T13:00:00Z"));
  assert.equal(learningLog(ledger).length, 2);
});

test("the weekly block lists the week's calls, counts bred challengers and says what it is waiting on", () => {
  const ledger = new Ledger(":memory:");
  const champ = recipe("waitchamp");
  const challenger: Recipe = { ...recipe("waitchallenger"), status: "challenger" };
  graded(ledger, champ, Array(REVIEW_WINDOW).fill(-0.5));
  selfReview(ledger, [champ], new Date("2026-12-21T12:00:00Z"));
  graded(ledger, challenger, Array(7).fill(0.2));
  logLearning(ledger, [
    { on: "2026-12-10", kind: "league", subject: "Old", text: "retired: too old to list" },
    { on: "2026-12-19", kind: "league", subject: "Variant A", text: "added: bred from X" },
    { on: "2026-12-19", kind: "league", subject: "Variant B", text: "added: bred from X" },
  ]);
  const waiting = waitingLines({
    recipes: [champ, challenger],
    graded: ledger.graded(),
    isBenched: (id) => isBenched(ledger, id),
    probation: probations(ledger),
    milestones: MILESTONES,
  });
  assert.match(
    waiting.join("\n"),
    /benched\): its last 20 ideas over 20 days average -0\.50R; it comes back once that is above zero and it is less than 8R below its best/,
  );
  assert.match(waiting.join("\n"), /\(challenger\): 7 of 20 graded ideas before the league weighs it/);
  const lines = learnedLines(learningLog(ledger), "2026-12-23", waiting).join("\n");
  assert.match(lines, /^WHAT THE DESK LEARNED/);
  assert.match(lines, /Dec 21, benched: waitchamp: it fell 10\.0R below its best/);
  assert.match(lines, /2 new challengers bred/);
  assert.doesNotMatch(lines, /too old to list/, "only the last seven days");
  assert.match(lines, /WAITING ON:/);
});

test("a quiet week still says nothing changed, and a new champion's progress to its first check", () => {
  const ledger = new Ledger(":memory:");
  const champ = recipe("quietchamp");
  graded(ledger, champ, Array(5).fill(0.1));
  const waiting = waitingLines({
    recipes: [champ],
    graded: ledger.graded(),
    isBenched: () => false,
    probation: {},
    milestones: MILESTONES,
  });
  const lines = learnedLines([], "2026-12-23", waiting).join("\n");
  assert.match(lines, /No strategy changed this week/);
  assert.match(lines, /quietchamp: 5 of 20 graded ideas and 5 of 5 days before its first bench check/);
});

test("the lessons page shows the desk's own calls, newest first, escaped", () => {
  const log: LearningEntry[] = [
    { on: "2026-12-18", kind: "benched", subject: "Breakout <long>", text: "older call qq1" },
    { on: "2026-12-22", kind: "reinstated", subject: "Breakout <long>", text: "newer call qq2" },
  ];
  const html = lessonsHtml([], log);
  assert.match(html, /From its own record/);
  assert.ok(html.indexOf("qq2") < html.indexOf("qq1"), "newest first");
  assert.match(html, /Breakout &lt;long&gt;/);
  assert.match(lessonsHtml([], []), /Nothing yet/);
});

test("the weekly league run sends the learned block and the dashboard writes the log to the lessons page", () => {
  const cli = readFileSync(new URL("../src/cli.ts", import.meta.url), "utf8");
  assert.match(cli, /phone\.send\("what the desk learned"/);
  assert.match(cli, /lessonsHtml\(loadLessons\(\), learningLog\(ledger\)\)/);
  assert.match(cli, /logLearning\(\s*ledger,\s*changes\.map/);
});
