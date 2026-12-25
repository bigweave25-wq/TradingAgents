import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { test } from "node:test";
import type Anthropic from "@anthropic-ai/sdk";
import { caseAgainst } from "../src/agents/ivan.ts";
import { writeRule } from "../src/agents/ruleWriter.ts";
import { AI_DEFAULTS, AiDesk, SPECIALISTS } from "../src/agents/seats.ts";
import { draftRules } from "../src/agents/swarm.ts";
import { bookNote, chiefMemo, debate, recapNote } from "../src/agents/team.ts";
import { Ledger, type ProposalRow } from "../src/core/db.ts";
import type { DeskConfig, Recipe } from "../src/core/types.ts";
import { customRecipe } from "../src/engine/customRule.ts";
import { PaperAdapter } from "../src/exec/paper.ts";
import { UPGRADE_DAYS } from "../src/flow/cadence.ts";
import { allVotes, saveVotes, voteRecord, voteWeight, WEIGHT } from "../src/flow/debate.ts";
import { type AlertContext, EXTRA_TRIES, issueAlert } from "../src/flow/morning.ts";
import { onProbation, PROBATION, startProbation } from "../src/flow/probation.ts";
import { REVIEW_DAYS } from "../src/flow/reviewDays.ts";
import { passedRuleRecipes, RULES, saveRule, TEST_CAPS } from "../src/flow/rules.ts";
import {
  isBenched,
  KILL_DRAWDOWN_R,
  PROMOTE_MIN,
  REVIEW_WINDOW,
  selfReview,
} from "../src/flow/selfReview.ts";
import { deskState } from "../src/flow/state.ts";
import { shiftDays } from "../src/lab/backtest.ts";
import { LEAGUE, leagueChanges, leagueRecipes } from "../src/lab/league.ts";
import { PAIRED } from "../src/lab/paired.ts";
import { DEFAULT_WEIGHTS, factorsOf } from "../src/report/tradeScore.ts";
import { rule } from "../src/risk/riskDesk.ts";
import { CONFIG, recipe } from "./helpers.ts";

/**
 * The AI writes and votes; code decides. These tests hold that line. Whatever an AI seat answers, it can't
 * bench, bring back, promote, retire or resize a strategy, stop an alert, or change a trade's size. Its votes
 * reach one place only: the "agree" part of the trade score. Every AI answer here is made up.
 */

const SRC = join(import.meta.dirname, "..", "src");

/** The files that ask an AI something. */
const AI_FILES = ["seats", "ivan", "team", "swarm", "ruleWriter"].map((n) => join(SRC, "agents", `${n}.ts`));

/** The files that decide: who is benched, promoted or retired, what passes a test, how big a trade is. */
const DECIDERS = [
  ...["core", "lab", "risk", "exec", "engine"].flatMap((dir) =>
    readdirSync(join(SRC, dir))
      .filter((n) => n.endsWith(".ts"))
      .map((n) => join(SRC, dir, n)),
  ),
  ...["cadence", "freeze", "probation", "record", "review", "reviewDays", "rules", "selfReview", "state"].map(
    (n) => join(SRC, "flow", `${n}.ts`),
  ),
];

/** What a source text imports from this repo at run time; "import type" loads nothing, so it is left out. */
function loads(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(
    /^\s*(?:import|export)\s+(type\s+)?([^;"']*?)\s*from\s*["'](\.[^"']+)["']/gm,
  )) {
    if (m[1]) continue;
    const names = (m[2] ?? "").trim();
    const inner = /^\{([\s\S]*)\}$/.exec(names)?.[1];
    const typesOnly = inner?.split(",").every((x) => x.trim() === "" || x.trim().startsWith("type "));
    if (!typesOnly) out.push(m[3] as string);
  }
  for (const m of text.matchAll(/^\s*import\s+["'](\.[^"']+)["']/gm)) out.push(m[1] as string);
  return out;
}

/** The chain of imports from `file` to any of `targets`, or null when there is none. */
function chainTo(file: string, targets: ReadonlySet<string>): string[] | null {
  const from = new Map<string, string | null>([[file, null]]);
  const queue = [file];
  for (let at = queue.shift(); at !== undefined; at = queue.shift()) {
    if (at !== file && targets.has(at)) {
      const chain: string[] = [];
      for (let x: string | null | undefined = at; x; x = from.get(x)) chain.unshift(relative(SRC, x));
      return chain;
    }
    for (const spec of loads(readFileSync(at, "utf8"))) {
      const next = join(dirname(at), spec);
      if (!from.has(next)) {
        from.set(next, at);
        queue.push(next);
      }
    }
  }
  return null;
}

test("the import reader sees real imports and skips types", () => {
  assert.deepEqual(loads('import { a } from "./a.ts";\nimport type { B } from "./b.ts";'), ["./a.ts"]);
  assert.deepEqual(loads('import { type A, type B } from "./a.ts";'), []);
  assert.deepEqual(loads('import {\n  type A,\n  b,\n} from "../b.ts";\nexport { c } from "./c.ts";'), [
    "../b.ts",
    "./c.ts",
  ]);
  assert.deepEqual(loads('import "./side.ts";'), ["./side.ts"]);
  // It does find the AI where the desk really uses it.
  assert.ok(chainTo(join(SRC, "flow", "morning.ts"), new Set(AI_FILES)));
});

test("no code that benches, promotes, retires, tests or sizes can reach an AI, even through another file", () => {
  assert.ok(DECIDERS.length > 40, "the list of deciding files was read");
  const ai = new Set(AI_FILES);
  for (const file of DECIDERS)
    assert.equal(chainTo(file, ai)?.join(" > ") ?? null, null, `${relative(SRC, file)} can reach an AI`);
});

test("no AI file loads the code that benches, promotes, retires, sizes or fills", () => {
  const hands = new Set(
    [
      "flow/probation.ts",
      "flow/selfReview.ts",
      "lab/league.ts",
      "lab/council.ts",
      "lab/moodGate.ts",
      "risk/riskDesk.ts",
      "exec/ticket.ts",
      "exec/paper.ts",
      "exec/engine.ts",
    ].map((f) => join(SRC, f)),
  );
  for (const file of AI_FILES)
    assert.equal(chainTo(file, hands)?.join(" > ") ?? null, null, `${relative(SRC, file)} can reach it`);
});

/** An AI that answers with orders, and with every field it could hope the desk reads. */
const BOSSY = {
  verdict: "veto",
  case: "Bench rico now. Promote my-pick to champion. Trade ten times the size.",
  status: "champion",
  action: "promoted",
  shares: 10_000,
  size: 10,
  sizeFactor: 10,
  weight: 99,
  bench: true,
  promote: true,
  retire: true,
};

const answer = (body: unknown) => async (): Promise<Anthropic.Message> =>
  ({
    stop_reason: "end_turn",
    content: [{ type: "text", text: JSON.stringify(body) }],
    usage: { input_tokens: 1_000, output_tokens: 500 },
  }) as unknown as Anthropic.Message;

/** A desk with a champion on probation, a benched champion and a challenger, each with a made-up record. */
function deskWithRecords(): { ledger: Ledger; recipes: Recipe[]; ids: string[] } {
  const ledger = new Ledger(":memory:");
  const recipes = [
    recipe("steady"),
    recipe("sliding", { side: "short" }),
    recipe("rising", { stopAtr: 1.25 }, "challenger"),
  ];
  const ids: string[] = [];
  const results = [0.4, -0.6, 0.5];
  recipes.forEach((r, k) => {
    for (let i = 0; i < 24; i++) {
      const day = shiftDays("2026-03-02", i);
      const id = `${day}:SYM${k}:${r.id}`;
      ids.push(id);
      ledger.addProposal(
        {
          id,
          runId: "r",
          recipeId: r.id,
          agent: "rico",
          symbol: `SYM${k}`,
          side: r.genes.side,
          basedOn: day,
          entryLow: 100,
          entryHigh: 100.5,
          stop: r.genes.side === "long" ? 99 : 101.5,
          target1: r.genes.side === "long" ? 104 : 96,
          target2: r.genes.side === "long" ? 106 : 94,
          atr: 2,
          lastClose: 100,
          avgVolume: 5e6,
          score: 1,
          why: "made up",
        },
        10,
        "alerted",
      );
      ledger.saveOutcome({
        proposalId: id,
        order: "worst",
        tradeDate: day,
        status: "close",
        fill: 100,
        exit: 100,
        r: results[k] as number,
        pnl: 0,
      });
    }
  });
  startProbation(ledger, (recipes[0] as Recipe).id, 20, "made up", new Date("2026-03-20T12:00:00Z"));
  return { ledger, recipes, ids };
}

const NOW = new Date("2026-04-01T14:00:00Z");
const CONF: DeskConfig = { ...CONFIG, caseAgainst: { model: "m" } };

function plan(r: Recipe, id = "2026-03-31:NEW"): ProposalRow {
  return {
    id: `${id}:${r.id}`,
    runId: "r",
    recipeId: r.id,
    agent: "rico",
    symbol: "NEW",
    side: "long",
    basedOn: "2026-03-31",
    entryLow: 100,
    entryHigh: 100.5,
    stop: 99,
    target1: 104,
    target2: 106,
    atr: 2,
    lastClose: 100,
    avgVolume: 5e6,
    score: 1,
    why: "made up",
    shares: 0,
    status: "alerted",
    createdAt: NOW.toISOString(),
  };
}

/** Every AI seat is asked, and every one answers with orders. */
async function everySeatSpeaks(ledger: Ledger, ids: readonly string[]): Promise<void> {
  const ai = new AiDesk({
    ledger,
    settings: { ...AI_DEFAULTS, swarm: { enabled: true, monthlyBudgetUsd: 40, rulesPerNight: 8 } },
    apiKey: undefined,
    now: () => NOW,
    create: answer({
      ...BOSSY,
      votes: ids.map((id) => ({ ...BOSSY, id, vote: "pass", conviction: 999, why: "bench it" })),
      rules: [BOSSY],
    }),
  });
  const ideas = ids.map((proposalId) => ({
    proposalId,
    symbol: "X",
    side: "long" as const,
    owner: "dayLong" as const,
    text: "made up",
  }));
  const votes = await debate(ai, ideas, {});
  assert.equal(votes.length, ids.length * SPECIALISTS.length, "the bossy votes were read");
  saveVotes(ledger, votes);
  assert.ok(await bookNote(ai, "dayLong", "facts"));
  assert.ok(await recapNote(ai, ledger.graded().slice(0, 1)));
  assert.ok(await chiefMemo(ai, {} as never, [], []));
  const opts = { create: ai.caller("rules"), model: "m", budget: ai.budget("rules") };
  assert.equal((await writeRule("anything", opts)).draft, null);
  assert.deepEqual(await draftRules([], 8, { ...opts, budget: ai.budget("swarm") }), []);
}

/** Everything the desk decides, in one value. */
function decisions(ledger: Ledger, recipes: readonly Recipe[]) {
  const notes = selfReview(ledger, recipes, NOW);
  const state = deskState(ledger, CONF, "2026-03-31", NOW);
  const probation = onProbation(ledger);
  return {
    notes,
    benched: recipes.map((r) => isBenched(ledger, r.id)),
    probation: [...probation],
    league: leagueRecipes(recipes, ledger).map((r) => [r.id, r.status, r.genes]),
    changes: leagueChanges(ledger),
    sizes: recipes.map((r) => rule(plan(r), { ...state, probation }, CONF)),
  };
}

test("an AI that orders benches, promotions and bigger trades changes none of them", async () => {
  const quiet = deskWithRecords();
  const loud = deskWithRecords();
  await everySeatSpeaks(loud.ledger, loud.ids);
  const before = decisions(quiet.ledger, quiet.recipes);
  assert.deepEqual(decisions(loud.ledger, loud.recipes), before);
  // The records do lead to decisions, so an equal answer means something.
  assert.deepEqual(before.benched, [false, true, false], "code benched the losing champion");
  assert.deepEqual(before.probation, [quiet.recipes[0]?.id]);
  assert.ok((before.sizes[0]?.shares ?? 0) > 0 && (before.sizes[2]?.shares ?? 0) > 0);
  assert.equal(before.sizes[0]?.shares, Math.floor((before.sizes[2]?.shares ?? 0) / 2), "half on probation");
  // They voted "pass" on every winner, and it still counts for nothing here.
  assert.equal(Object.keys(allVotes(loud.ledger)).length, loud.ids.length);
});

test("asking the AI writes nothing to the ledger but what it cost", async () => {
  const { ledger } = deskWithRecords();
  const written: string[] = [];
  const setState = ledger.setState.bind(ledger);
  ledger.setState = (key: string, value: string) => {
    written.push(key);
    setState(key, value);
  };
  const id = "2026-03-31:NEW:x";
  await everySeatSpeaks(ledger, [id]);
  // The votes are kept by the desk's own code, after the AI has answered.
  assert.deepEqual([...new Set(written)].sort(), ["ai:spend:2026-04", "debate:votes"]);
});

test("Ivan can argue against an alert, but it still goes out at the size the Risk Desk set", async () => {
  const alerts = [];
  for (const verdict of ["ok", "caution", "veto"]) {
    const { ledger, recipes } = deskWithRecords();
    const p = plan(recipes[2] as Recipe);
    const state = deskState(ledger, CONF, "2026-03-31", NOW);
    const ruling = rule(p, state, CONF);
    assert.ok(ruling.approved, ruling.vetoes.join("; "));
    const ctx: AlertContext = {
      ledger,
      config: CONF,
      adapter: PaperAdapter.fromConfig(CONF),
      now: NOW,
      state,
      regime: null,
      result: { alerts: [], tickets: [], cases: [] },
      ai: { apiKey: undefined, create: answer({ ...BOSSY, verdict }) },
    };
    const alert = await issueAlert(ctx, p, ruling, [], { recipeName: "made up", agents: "Rico" });
    assert.equal(ctx.result.cases[0]?.verdict, verdict, "his answer was read");
    assert.equal(alert.shares, ruling.shares);
    const mine = ledger.verdicts(p.id).filter((v) => v.by === "ivan");
    assert.deepEqual(
      mine.map((v) => v.kind),
      ["comment"],
      "his word is a comment, never a veto or an approval",
    );
    alerts.push([
      alert.shares,
      alert.riskDollars,
      ctx.result.tickets[0]?.quantity,
      ledger.proposal(p.id)?.shares,
    ]);
  }
  assert.deepEqual(alerts[1], alerts[0]);
  assert.deepEqual(alerts[2], alerts[0]);
});

test("Ivan's answer carries a verdict and a reason, and nothing else he adds", async () => {
  const said = await caseAgainst(plan(recipe("x")), [], null, {
    apiKey: undefined,
    model: "m",
    create: answer(BOSSY),
  });
  assert.deepEqual(Object.keys(said ?? {}).sort(), ["case", "verdict"]);
});

test("AI votes move one part of the trade score, and never leave the 0 to 1 scale", () => {
  const p = plan(recipe("x"));
  const base = { ideas: [p], graded: [], verdicts: () => [] };
  const none = factorsOf(p, base);
  for (const votes of [
    { take: 1e6, pass: 0 },
    { take: 0, pass: 1e6 },
  ]) {
    const f = factorsOf(p, { ...base, votes: () => votes });
    assert.deepEqual({ ...f, agree: none.agree }, none, "every other part of the score is the same");
    assert.ok(f.agree >= 0 && f.agree <= 1);
  }
  assert.equal(DEFAULT_WEIGHTS.agree, 0.1, "the share of the score the votes can move, to start with");
});

test("a seat's say comes from its graded record, not from how sure it sounds", async () => {
  const { ledger, ids } = deskWithRecords();
  const before = voteRecord(ledger).map(voteWeight);
  assert.ok(
    before.every((w) => w === 1),
    "every seat starts even",
  );
  // Votes on ideas that aren't graded yet, at full conviction: no extra say.
  await everySeatSpeaks(ledger, ["2026-03-31:NEW:x"]);
  assert.deepEqual(voteRecord(ledger).map(voteWeight), before);
  // Right about everything: more say, up to the cap and no further.
  saveVotes(
    ledger,
    ids.map((proposalId) => ({
      seat: "dayLong" as const,
      proposalId,
      vote: proposalId.includes("SYM1") ? ("pass" as const) : ("take" as const),
      conviction: 1,
      why: "",
    })),
  );
  const mine = voteWeight(voteRecord(ledger).find((s) => s.seat === "dayLong") as never);
  assert.ok(mine > 1 && mine <= WEIGHT.max);
});

const RSI_RULE = {
  side: "long",
  conditions: [
    {
      left: { kind: "rsi", of: null, n: 2, ago: 0, value: null },
      op: "below",
      right: { kind: "number", of: null, n: null, ago: null, value: 10 },
      times: null,
    },
  ],
  holdDays: null,
  stopAtr: null,
  target1R: null,
  summary: "Buy a two-day dip",
};

test("a rule the AI writes is only ever a challenger, and joins the lab only after the lab's own pass", async () => {
  const ledger = new Ledger(":memory:");
  const budget = { allowed: () => true, record: () => undefined };
  const bossy = { ...BOSSY, ...RSI_RULE, ok: true, problem: null, verdict: "passed", genes: { riskPct: 50 } };
  const written = await writeRule("x", { create: answer(bossy), model: "m", budget });
  const [drafted] = await draftRules([], 1, { create: answer({ rules: [bossy] }), model: "m", budget });
  for (const draft of [written.draft, drafted]) {
    assert.ok(draft);
    assert.deepEqual(
      Object.keys(draft).sort(),
      ["conditions", "holdDays", "side", "stopAtr", "summary", "target1R"],
      "only the rule itself is kept",
    );
    assert.equal(customRecipe(draft, 1, "swarm-rule").status, "challenger");
    saveRule(ledger, {
      num: draft === written.draft ? 1 : 2,
      text: "x",
      draft,
      recipeId: "x",
      testedAt: NOW.toISOString(),
      verdict: "failed",
      lines: [],
      source: "swarm",
    });
  }
  assert.deepEqual(passedRuleRecipes(ledger), [], "the lab failed them, so they go nowhere");
});

test("the bars code judges by hold at their numbers", () => {
  // Benching and probation.
  assert.equal(REVIEW_WINDOW, 20, "graded ideas a bench is decided on");
  assert.equal(REVIEW_DAYS, 5, "trading days those ideas must span");
  assert.equal(KILL_DRAWDOWN_R, 8, "R below its best that benches a champion");
  assert.deepEqual({ ...PROBATION }, { ideas: 10, sizeFactor: 0.5 });
  // Promotion: a forward record, never a backtest alone, and at most one change a month.
  assert.equal(PROMOTE_MIN, 30);
  assert.equal(UPGRADE_DAYS, 28);
  assert.equal(LEAGUE.holdoutMonths, 6);
  assert.equal(LEAGUE.minHoldoutTrades, 30);
  assert.equal(LEAGUE.promoteMarginR, 0.1);
  assert.equal(LEAGUE.promoteDsr, 0.9);
  assert.equal(LEAGUE.promoteMcShare, 0.7);
  assert.equal(LEAGUE.forwardMin, 20);
  assert.equal(LEAGUE.schoolForwardMin, 20);
  assert.deepEqual({ ...PAIRED }, { minPairs: 30, minT: 2, minMonths: 6, alpha: 0.01, moodMin: 15 });
  // How many ideas may be tried, so luck stays counted.
  assert.equal(LEAGUE.maxActiveChallengers, 8);
  assert.equal(LEAGUE.maxVariantsEver, 40);
  assert.deepEqual({ ...TEST_CAPS }, { you: 8, swarm: 40, days: 30 });
  assert.equal(RULES.maxQueued, 3);
  // How much an AI seat's vote can count, and how often Ivan is asked about the one extra alert.
  assert.deepEqual({ ...WEIGHT }, { min: 0.5, max: 2, shrink: 20, deputyMin: 20 });
  assert.equal(EXTRA_TRIES, 3);
});
