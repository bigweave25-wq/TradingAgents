import assert from "node:assert/strict";
import { test } from "node:test";
import { chiefHealth, resultStats } from "../src/agents/chief.ts";
import { AI_DEFAULTS, AiDesk } from "../src/agents/seats.ts";
import { Ledger } from "../src/core/db.ts";
import type { Recipe } from "../src/core/types.ts";
import { shiftDays } from "../src/lab/backtest.ts";
import { CONFIG, recipe } from "./helpers.ts";

// Made-up ideas on a made-up symbol: no real prices. A null result is an idea that never filled.
let n = 0;
function grade(ledger: Ledger, r: Recipe, results: (number | null)[]) {
  for (const value of results) {
    const day = shiftDays("2024-01-01", n++);
    const id = `${day}:ZZZ:${r.id}`;
    ledger.addProposal(
      {
        id,
        runId: "r",
        recipeId: r.id,
        agent: "rico",
        symbol: "ZZZ",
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
      "shadow",
    );
    ledger.saveOutcome({
      proposalId: id,
      order: "worst",
      tradeDate: day,
      status: value === null ? "no_fill" : "close",
      fill: value === null ? null : 10,
      exit: value === null ? null : 10,
      r: value ?? 0,
      pnl: 0,
    });
  }
}

const health = (ledger: Ledger, recipes: Recipe[]) =>
  chiefHealth({
    ledger,
    config: CONFIG,
    recipes,
    tickets: [],
    spy: null,
    ai: new AiDesk({ ledger, settings: AI_DEFAULTS, apiKey: undefined }),
    now: new Date("2026-12-20T15:00:00Z"),
  });

test("no graded ideas: win rate and average result are null, not 0", () => {
  assert.deepEqual(resultStats([]), { ideas: 0, filled: 0, wins: 0, winRatePct: null, avgR: null });
  const h = health(new Ledger(":memory:"), []);
  assert.equal(h.graded.total, 0);
  assert.equal(h.graded.winRatePct, null);
  assert.equal(h.graded.avgR, null);
  assert.deepEqual(h.benchedStats, []);
});

test("graded ideas: win rate and average result count filled ideas only", () => {
  const ledger = new Ledger(":memory:");
  const a = recipe("stats-a");
  grade(ledger, a, [2, -1, 0.5, -1, null]);
  const h = health(ledger, [a]);
  assert.equal(h.graded.total, 5);
  assert.equal(h.graded.ideas, 5);
  assert.equal(h.graded.filled, 4);
  assert.equal(h.graded.wins, 2);
  assert.equal(h.graded.winRatePct, 50);
  assert.equal(h.graded.avgR, 0.13, "(2 - 1 + 0.5 - 1) / 4, rounded");
});

test("ideas that never filled, or only losers: null with no fills, 0% with fills", () => {
  const ledger = new Ledger(":memory:");
  grade(ledger, recipe("nofill"), [null, null]);
  const none = health(ledger, []).graded;
  assert.equal(none.ideas, 2);
  assert.equal(none.filled, 0);
  assert.equal(none.winRatePct, null);
  assert.equal(none.avgR, null);
  const losers = new Ledger(":memory:");
  grade(losers, recipe("losers"), [-1, 0, -0.5]);
  const lost = health(losers, []).graded;
  assert.equal(lost.winRatePct, 0, "a flat 0R is not a win");
  assert.equal(lost.avgR, -0.5);
});

test("benched Rico strategies get their own win rate, average result and reason", () => {
  const ledger = new Ledger(":memory:");
  const short = recipe("rico-breakdown-short", { side: "short" });
  const long = recipe("rico-breakout-long", { side: "long" });
  const live = recipe("rico-open-atr-long", { side: "long", trendFast: 10 });
  grade(ledger, short, [-1, -1, 1.5, null]);
  grade(ledger, live, [3, 3]);
  ledger.setState(`benched:${short.id}`, "its last 20 average -0.17R");
  ledger.setState(`benched:${long.id}`, "it fell 10.0R below its best (the limit is 10R)");
  const h = health(ledger, [short, long, live]);
  assert.deepEqual(h.benched, ["rico-breakdown-short", "rico-breakout-long"], "unchanged list of names");
  assert.deepEqual(h.benchedStats, [
    {
      name: "rico-breakdown-short",
      why: "its last 20 average -0.17R",
      ideas: 4,
      filled: 3,
      wins: 1,
      winRatePct: 33.3,
      avgR: -0.17,
    },
    {
      name: "rico-breakout-long",
      why: "it fell 10.0R below its best (the limit is 10R)",
      ideas: 0,
      filled: 0,
      wins: 0,
      winRatePct: null,
      avgR: null,
    },
  ]);
  assert.equal(h.graded.total, 6, "every graded idea, benched or not");
  assert.equal(h.graded.winRatePct, 60);
});

test("a reinstated recipe drops out of the benched stats", () => {
  const ledger = new Ledger(":memory:");
  const r = recipe("rico-breakdown-short", { side: "short", trendFast: 30 });
  grade(ledger, r, [1]);
  ledger.setState(`benched:${r.id}`, "");
  assert.deepEqual(health(ledger, [r]).benchedStats, []);
});
