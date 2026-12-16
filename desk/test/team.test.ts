import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import type Anthropic from "@anthropic-ai/sdk";
import { aiFailure, chiefHealth, type Health, runHealth, sendWarnings } from "../src/agents/chief.ts";
import { writeRule } from "../src/agents/ruleWriter.ts";
import {
  AI_DEFAULTS,
  AI_ERROR_KEY,
  AiDesk,
  estimateMonthly,
  monthSpend,
  ownerOf,
  SEAT_NAMES,
} from "../src/agents/seats.ts";
import { draftRules } from "../src/agents/swarm.ts";
import { bookNote, debate, parseVotes, type Vote, voteLine } from "../src/agents/team.ts";
import { Ledger } from "../src/core/db.ts";
import { checkSecRequest } from "../src/core/guard.ts";
import type { Recipe } from "../src/core/types.ts";
import { filingsLine, secGetter } from "../src/data/sec.ts";
import { onProbation, startProbation } from "../src/flow/probation.ts";
import { noteSwarmTried, RULES, savedRules, saveRule, swarmTried } from "../src/flow/rules.ts";
import { selfReview } from "../src/flow/selfReview.ts";
import { shiftDays } from "../src/lab/backtest.ts";
import { ONE_CHANGES } from "../src/lab/doctor.ts";
import { CONFIG, GENES, recipe } from "./helpers.ts";

function fakeCreate(text: string, calls: { n: number }) {
  return async (_p: Anthropic.MessageCreateParamsNonStreaming) => {
    calls.n++;
    return {
      stop_reason: "end_turn",
      content: [{ type: "text", text }],
      usage: { input_tokens: 2_000, output_tokens: 1_000 },
    } as unknown as Anthropic.Message;
  };
}

test("without a key every seat is off and the desk carries on", async () => {
  const ledger = new Ledger(":memory:");
  const ai = new AiDesk({ ledger, settings: AI_DEFAULTS, apiKey: undefined });
  assert.equal(ai.hasKey, false);
  for (const s of SEAT_NAMES) assert.equal(ai.seatOn(s), false);
  assert.equal(await ai.write("chief", "s", "p"), null);
  assert.equal(await bookNote(ai, "dayLong", "facts"), null);
  assert.deepEqual(
    await debate(ai, [{ proposalId: "a", symbol: "ABC", side: "long", owner: "dayLong", text: "t" }], {}),
    [],
  );
  assert.equal(monthSpend(ledger).calls, 0);
});

test("a seat's call is labeled and its cost counted against the month's budget", async () => {
  const ledger = new Ledger(":memory:");
  const calls = { n: 0 };
  const now = () => new Date("2026-12-14T15:00:00Z");
  const ai = new AiDesk({
    ledger,
    settings: { ...AI_DEFAULTS, monthlyBudgetUsd: 0.03 },
    apiKey: undefined,
    create: fakeCreate("Calm, above its long average.", calls),
    now,
  });
  const note = await bookNote(ai, "dayLong", "facts");
  assert.match(note ?? "", /^Rico, day-trade longs \(AI draft\): Calm/);
  // 2,000 in at $4 and 1,000 out at $20 a million: $0.028.
  const spend = monthSpend(ledger, now());
  assert.equal(spend.calls, 1);
  assert.ok(Math.abs(spend.total - 0.028) < 1e-9);
  await ai.write("chief", "s", "p");
  assert.ok(ai.overBudget(), "over the $0.03 cap after the second call");
  assert.equal(await ai.write("chief", "s", "p"), null, "quiet once over budget");
  assert.equal(calls.n, 2);
});

test("a daily AI cap ($20 by default) quiets the seats until the next day, inside the month's cap", async () => {
  assert.equal(AI_DEFAULTS.dailyBudgetUsd, 20);
  const desk = JSON.parse(readFileSync(new URL("../config/desk.json", import.meta.url), "utf8"));
  assert.equal(desk.ai.dailyBudgetUsd, 20, "the shipped config keeps the $20 day");
  const ledger = new Ledger(":memory:");
  const calls = { n: 0 };
  let at = new Date("2026-12-14T15:00:00Z");
  // 2,000 in at $4 and 1,000 out at $20 a million: $0.028 a call; a $0.05 day allows two.
  const ai = new AiDesk({
    ledger,
    settings: { ...AI_DEFAULTS, dailyBudgetUsd: 0.05 },
    apiKey: undefined,
    create: fakeCreate("x", calls),
    now: () => at,
  });
  await ai.write("chief", "s", "p");
  await ai.write("chief", "s", "p");
  assert.ok(ai.overDailyBudget(), "over the day's cap");
  assert.ok(!ai.overMonthlyBudget(), "far under the month's");
  assert.ok(ai.overBudget());
  assert.equal(await ai.write("chief", "s", "p"), null, "quiet for the rest of the day");
  assert.equal(calls.n, 2);
  assert.equal(ai.budget("ivan").allowed(), false, "every seat, Ivan included");
  const health = chiefHealth({
    ledger,
    config: { ...CONFIG, ai: { ...AI_DEFAULTS, dailyBudgetUsd: 0.05 } },
    recipes: [],
    tickets: [],
    spy: null,
    ai,
    now: at,
  });
  assert.ok(
    health.problems.some((p) => /today's \$0\.05 AI limit/.test(p)),
    health.problems.join("; "),
  );
  at = new Date("2026-12-15T15:00:00Z");
  assert.ok(!ai.overBudget(), "a new day starts fresh");
  assert.notEqual(await ai.write("chief", "s", "p"), null);
  assert.equal(monthSpend(ledger, at).calls, 3, "the month still counts every call");
});

test("the phone gets one warning at 50% and one at 80% of the month's AI budget", async () => {
  const ledger = new Ledger(":memory:");
  const calls = { n: 0 };
  let at = new Date("2026-12-14T15:00:00Z");
  // $0.028 a call against a $0.10 month: 50% after two calls, 80% after three.
  const ai = new AiDesk({
    ledger,
    settings: { ...AI_DEFAULTS, monthlyBudgetUsd: 0.1 },
    apiKey: undefined,
    create: fakeCreate("x", calls),
    now: () => at,
  });
  const quiet = { problems: [] } as unknown as Health;
  const phone: string[] = [];
  const send = async (text: string) => {
    phone.push(text);
  };
  await ai.write("chief", "s", "p");
  assert.deepEqual(await sendWarnings(ledger, quiet, ai, send), [], "under half: nothing");
  await ai.write("chief", "s", "p");
  // Not sent while there is no phone to send to, nor when the send fails: it waits for a later run.
  assert.deepEqual(await sendWarnings(ledger, quiet, ai, null), []);
  await assert.rejects(
    sendWarnings(ledger, quiet, ai, async () => {
      throw new Error("telegram down");
    }),
  );
  const half = await sendWarnings(ledger, quiet, ai, send);
  assert.equal(half.length, 1);
  assert.match(
    half[0] ?? "",
    /^HELM \(CAPTAIN\): the AI seats have spent \$0\.06, over 50% of this month's \$0\.1 budget\./,
  );
  assert.deepEqual(await sendWarnings(ledger, quiet, ai, send), [], "sent once");
  await ai.write("chief", "s", "p");
  const eighty = await sendWarnings(ledger, quiet, ai, send);
  assert.equal(eighty.length, 1);
  assert.match(eighty[0] ?? "", /over 80% of this month's/);
  assert.deepEqual(await sendWarnings(ledger, quiet, ai, send), [], "sent once");
  assert.equal(phone.length, 2);
  at = new Date("2027-01-02T15:00:00Z");
  assert.deepEqual(await sendWarnings(ledger, quiet, ai, send), [], "a new month starts with nothing spent");
});

test("a seat switched off in config stays quiet with a key", async () => {
  const ledger = new Ledger(":memory:");
  const calls = { n: 0 };
  const ai = new AiDesk({
    ledger,
    settings: { ...AI_DEFAULTS, seats: { week: false } },
    apiKey: undefined,
    create: fakeCreate("x", calls),
  });
  assert.equal(ai.seatOn("week"), false);
  assert.equal(ai.seatOn("chief"), true);
  assert.equal(await ai.write("week", "s", "p"), null);
  assert.equal(calls.n, 0);
});

test("the monthly estimate covers all eight seats and stays modest", () => {
  const e = estimateMonthly(AI_DEFAULTS);
  assert.deepEqual(Object.keys(e.bySeat).sort(), [...SEAT_NAMES].sort());
  assert.ok(e.total > 5 && e.total < AI_DEFAULTS.monthlyBudgetUsd, `estimate ${e.total}`);
});

test("the Chief counts a skipped scan and review, but nothing due before the desk's first run", () => {
  const ledger = new Ledger(":memory:");
  assert.ok(
    runHealth(ledger).every((r) => r.missed === null),
    "no runs at all: nothing missed",
  );
  ledger.finishRun(ledger.startRun("scan"), "ran");
  ledger.finishRun(ledger.startRun("review"), "ran");
  assert.ok(
    runHealth(ledger).every((r) => r.missed === null),
    "right after the first run",
  );
  const later = new Date(Date.now() + 7 * 86_400_000);
  const missed = runHealth(ledger, later).flatMap((r) => (r.missed ? [r.kind] : []));
  assert.ok(missed.includes("scan") && missed.includes("review"), `missed: ${missed}`);
});

test("each Chief warning is sent once while it lasts, and again if it comes back", async () => {
  const ledger = new Ledger(":memory:");
  const h = (problems: string[]) => ({ problems }) as unknown as Health;
  const phone: string[] = [];
  const send = async (text: string) => {
    phone.push(text);
  };
  const missed = h(["the morning scan for Mon, Dec 14 didn't run"]);
  assert.deepEqual(await sendWarnings(ledger, missed, null, send), [
    "HELM (CAPTAIN): the morning scan for Mon, Dec 14 didn't run.",
  ]);
  assert.deepEqual(await sendWarnings(ledger, missed, null, send), []);
  assert.deepEqual(await sendWarnings(ledger, h([]), null, send), []);
  assert.equal((await sendWarnings(ledger, missed, null, send)).length, 1);
  assert.equal(phone.length, 2);
});

test("a Chief warning counts as sent only once it reaches the phone", async () => {
  const ledger = new Ledger(":memory:");
  const missed = { problems: ["the morning scan for Mon, Dec 14 didn't run"] } as unknown as Health;
  // No bot set up: nothing is sent, and nothing is marked sent.
  assert.deepEqual(await sendWarnings(ledger, missed, null, null), []);
  // Telegram down: the send fails, and the warning waits for the next run.
  const down = async () => {
    throw new Error("telegram: 429 Too Many Requests");
  };
  await assert.rejects(sendWarnings(ledger, missed, null, down), /429/);
  const phone: string[] = [];
  assert.equal(
    (
      await sendWarnings(ledger, missed, null, async (t) => {
        phone.push(t);
      })
    ).length,
    1,
  );
  assert.match(phone[0] ?? "", /morning scan/);
});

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
      "alerted",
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

test("probation: half size until ten more graded ideas, then passed or benched again", () => {
  const ledger = new Ledger(":memory:");
  const a = recipe("proba");
  graded(ledger, a, Array(5).fill(0.2));
  startProbation(ledger, a.id, 5, "test");
  assert.ok(onProbation(ledger).has(a.id));
  graded(ledger, a, Array(9).fill(0.3));
  assert.deepEqual(selfReview(ledger, [a]), [], "nine of ten: no verdict yet");
  graded(ledger, a, [0.3]);
  assert.equal(selfReview(ledger, [a])[0]?.action, "passed probation");
  assert.equal(onProbation(ledger).has(a.id), false);

  const b = recipe("probb");
  graded(ledger, b, Array(5).fill(0.2));
  startProbation(ledger, b.id, 5, "test");
  graded(ledger, b, Array(10).fill(-0.3));
  const [note] = selfReview(ledger, [b]);
  assert.equal(note?.action, "failed probation");
  assert.match(note?.reason ?? "", /benched again/, "the only champion on its side is benched, not retired");
});

test("the Doctor's one-step changes each move one setting and keep the genes valid", () => {
  for (const c of ONE_CHANGES) {
    const g = c.apply(GENES);
    if (!g) continue;
    // An exit change for a multi-day hold may also lengthen the hold to three days, and says so.
    const moved = [...new Set([...Object.keys(GENES), ...Object.keys(g)])]
      .filter(
        (k) => JSON.stringify(g[k as keyof typeof g]) !== JSON.stringify(GENES[k as keyof typeof GENES]),
      )
      .filter((k) => !(k === "holdDays" && c.label.includes("held 3+ days")));
    assert.equal(moved.length, 1, `${c.label} moved ${moved}`);
    assert.ok(g.stopAtr > 0 && g.target1R > 0 && g.target2R >= g.target1R, c.label);
  }
});

test("the SEC guard allows only the free filing reads", () => {
  for (const ok of [
    "https://www.sec.gov/files/company_tickers.json",
    "https://data.sec.gov/submissions/CIK0000320193.json",
    "https://www.sec.gov/Archives/edgar/data/320193/000032019326000001/aapl-8k.htm",
  ])
    assert.doesNotThrow(() => checkSecRequest(ok));
  for (const bad of [
    "https://www.sec.gov/cgi-bin/browse-edgar?action=getcompany",
    "https://data.sec.gov/api/xbrl/frames/x.json",
    "http://data.sec.gov/submissions/CIK0000320193.json",
    "https://evil.example/submissions/CIK0000320193.json",
  ])
    assert.throws(() => checkSecRequest(bad), /paper-only guard/);
  assert.throws(() => checkSecRequest("https://www.sec.gov/files/company_tickers.json", "POST"));
});

test("filings read in plain words, and stay off without a contact email", () => {
  assert.equal(filingsLine([], 0), null);
  const line = filingsLine([{ form: "8-K", date: "2026-12-11", items: ["2.02", "9.01"], url: "u" }], 2);
  assert.match(
    line ?? "",
    /^FILINGS \(SEC, last few days\): 8-K on 2026-12-11: results \(earnings\); 2 insider Form 4s\.$/,
  );
  assert.equal(secGetter({}), null);
  assert.equal(secGetter({ SEC_CONTACT_EMAIL: "not an email" }), null);
  assert.ok(secGetter({ SEC_CONTACT_EMAIL: "desk@example.com" }));
});

test("each strategy has one specialist owner, by hold length, side and the moonshot list", () => {
  const owner = (name: string, side: "long" | "short", holdDays?: number) =>
    ownerOf({ name, genes: { side, ...(holdDays ? { holdDays } : {}) } });
  assert.equal(owner("rico-breakout-long", "long"), "dayLong");
  assert.equal(owner("rico-breakdown-short", "short"), "dayShort");
  assert.equal(owner("rico-breakout-long-hold2", "long", 2), "twoDay");
  assert.equal(owner("rico-breakdown-short-hold3", "short", 3), "threeDay");
  assert.equal(owner("rico-breakout-long-hold5", "long", 5), "week");
  assert.equal(owner("moonshot", "long"), "moonshot");
});

test("votes are parsed strictly and tallied with the owner and the strongest dissent", () => {
  const ids = new Set(["a", "b"]);
  const votes = parseVotes(
    "dayShort",
    'Here: {"votes":[{"id":"a","vote":"pass","conviction":9,"why":"weak volume"},{"id":"zzz","vote":"take"},{"id":"b","vote":"maybe"}]}',
    ids,
  );
  assert.deepEqual(votes, [
    { seat: "dayShort", proposalId: "a", vote: "pass", conviction: 5, why: "weak volume" },
  ]);
  assert.deepEqual(parseVotes("week", "no json here", ids), []);
  const all: Vote[] = [
    ...votes,
    { seat: "dayLong", proposalId: "a", vote: "take", conviction: 4, why: "clean breakout" },
    { seat: "twoDay", proposalId: "a", vote: "take", conviction: 2, why: "ok" },
  ];
  assert.equal(
    voteLine(all, { proposalId: "a", owner: "dayLong" }),
    "DESK VOTE (AI): 2 take, 1 pass. Owner Rico take 4/5: clean breakout. Strongest dissent: Sasha pass 5/5: weak volume.",
  );
  assert.equal(voteLine(all, { proposalId: "b", owner: "dayLong" }), null);
});

test("a debate asks each specialist once and keeps only valid votes", async () => {
  const ledger = new Ledger(":memory:");
  const calls = { n: 0 };
  const ai = new AiDesk({
    ledger,
    settings: AI_DEFAULTS,
    apiKey: undefined,
    create: fakeCreate('{"votes":[{"id":"a","vote":"take","conviction":3,"why":"fits"}]}', calls),
  });
  const votes = await debate(
    ai,
    [{ proposalId: "a", symbol: "ABC", side: "long", owner: "dayLong", text: "ABC long" }],
    {},
  );
  assert.equal(calls.n, 6, "one call per specialist");
  assert.equal(votes.length, 6);
});

test("each specialist's votes are scored against how the ideas did", async () => {
  const { debateWindow, saveVotes, takeDebateSlot, voteRecord, voteRecordLine } = await import(
    "../src/flow/debate.ts"
  );
  const ledger = new Ledger(":memory:");
  const r = recipe("scored");
  graded(ledger, r, [1, -1]);
  const ids = ledger.graded().map((g) => g.proposal.id);
  saveVotes(ledger, [
    { seat: "dayLong", proposalId: ids[0] as string, vote: "take", conviction: 4, why: "" },
    { seat: "dayLong", proposalId: ids[1] as string, vote: "pass", conviction: 4, why: "" },
  ]);
  const score = voteRecord(ledger).find((s) => s.seat === "dayLong");
  assert.equal(score?.edge, 2);
  assert.match(voteRecordLine(score as never), /votes were worth \+2\.00R a trade/);
  // 15:00 UTC is 10:00 in New York: the "open" window. One debate a window, two a day here.
  const open = new Date("2026-12-14T15:00:00Z");
  assert.ok(takeDebateSlot(ledger, 2, open));
  assert.equal(takeDebateSlot(ledger, 2, open), false, "one debate a window");
  assert.equal(debateWindow(new Date("2026-12-14T13:00:00Z")).window, "pre-market");
  assert.equal(debateWindow(new Date("2026-12-14T18:00:00Z")).window, "afternoon");
  assert.equal(debateWindow(new Date("2026-12-14T22:00:00Z")).window, "after-close");
  assert.ok(takeDebateSlot(ledger, 2, new Date("2026-12-14T18:00:00Z")));
  assert.equal(
    takeDebateSlot(ledger, 2, new Date("2026-12-14T22:00:00Z")),
    false,
    "two debates a day at most",
  );
});

test("a failed AI call is saved and the Chief warns about it for a day", async () => {
  const ledger = new Ledger(":memory:");
  const now = () => new Date("2026-12-14T15:00:00Z");
  const ai = new AiDesk({
    ledger,
    settings: AI_DEFAULTS,
    apiKey: undefined,
    create: async () => {
      throw Object.assign(new Error("bad key"), {
        status: 401,
        error: { error: { type: "authentication_error" } },
      });
    },
    now,
  });
  assert.equal(await ai.write("chief", "s", "p"), null);
  const saved = JSON.parse(ledger.getState(AI_ERROR_KEY) ?? "{}") as { what: string; seat: string };
  assert.equal(saved.what, "HTTP 401 authentication_error");
  assert.doesNotMatch(JSON.stringify(saved), /bad key/, "only the status and type are kept");
  assert.match(aiFailure(ledger, now())[0] ?? "", /an AI call failed \(chief: HTTP 401/);
  assert.deepEqual(aiFailure(ledger, new Date("2026-12-16T15:00:00Z")), [], "gone after a day");
  ledger.close();
});

const rsiDraft = (summary: string, n = 2) => ({
  side: "long",
  conditions: [
    {
      left: { kind: "rsi", of: null, n, ago: null, value: null },
      op: "below",
      right: { kind: "number", of: null, n: null, ago: null, value: 10 },
      times: null,
    },
  ],
  holdDays: null,
  stopAtr: null,
  target1R: null,
  summary,
});

test("the strategy swarm is off unless switched on, and stops at its own monthly limit", () => {
  const ledger = new Ledger(":memory:");
  const calls = { n: 0 };
  const create = fakeCreate("{}", calls);
  const off = new AiDesk({ ledger, settings: AI_DEFAULTS, apiKey: undefined, create });
  assert.equal(off.allowed("swarm"), false, "off by default, even with a key");
  assert.equal(off.caller("swarm"), null);
  assert.equal(estimateMonthly(AI_DEFAULTS).bySeat.swarm, 0, "costs nothing while off");
  const settings = { ...AI_DEFAULTS, swarm: { enabled: true, monthlyBudgetUsd: 0.02, rulesPerNight: 8 } };
  const on = new AiDesk({ ledger, settings, apiKey: undefined, create });
  assert.equal(on.allowed("swarm"), true);
  assert.ok(estimateMonthly(settings).bySeat.swarm > 0);
  on.record("swarm", { input_tokens: 2_000, output_tokens: 1_000 });
  assert.equal(on.allowed("swarm"), false, "its own limit is spent");
  assert.equal(on.allowed("rules"), true, "the rest of the desk carries on");
});

test("the swarm's drafts are checked: broken, repeated and already-tried rules are dropped", async () => {
  const ledger = new Ledger(":memory:");
  const calls = { n: 0 };
  const body = JSON.stringify({
    rules: [
      rsiDraft("RSI(2) under 10"),
      rsiDraft("RSI(2) under 10"),
      rsiDraft("Tried before"),
      rsiDraft("Too long a lookback", 999),
      { ...rsiDraft("Bad side"), side: "sideways" },
      rsiDraft("RSI(3) under 10", 3),
    ],
  });
  const ai = new AiDesk({
    ledger,
    settings: { ...AI_DEFAULTS, swarm: { enabled: true, monthlyBudgetUsd: 40, rulesPerNight: 8 } },
    apiKey: undefined,
    create: fakeCreate(body, calls),
  });
  const drafts = await draftRules([{ summary: "Tried before", verdict: "failed", why: "lost money" }], 8, {
    create: ai.caller("swarm"),
    model: "m",
    budget: ai.budget("swarm"),
  });
  assert.deepEqual(
    drafts.map((d) => d.summary),
    ["RSI(2) under 10", "RSI(3) under 10"],
  );
  assert.equal(calls.n, 1);
  assert.ok((monthSpend(ledger).bySeat.swarm ?? 0) > 0, "priced into the month");
  const capped = await draftRules([], 1, {
    create: ai.caller("swarm"),
    model: "m",
    budget: ai.budget("swarm"),
  });
  assert.equal(capped.length, 1, "never more than asked for");
});

test("each AI seat sets its effort: low for short answers, medium for the rule writer and the swarm", async () => {
  const seen: Anthropic.MessageCreateParamsNonStreaming[] = [];
  const create = async (p: Anthropic.MessageCreateParamsNonStreaming) => {
    seen.push(p);
    return {
      stop_reason: "end_turn",
      content: [{ type: "text", text: "{}" }],
      usage: { input_tokens: 1, output_tokens: 1 },
    } as unknown as Anthropic.Message;
  };
  const budget = { allowed: () => true, record: () => {} };
  await writeRule("buy new 20 day highs", { create, model: "m", budget });
  await draftRules([], 1, { create, model: "m", budget });
  const ai = new AiDesk({ ledger: new Ledger(":memory:"), settings: AI_DEFAULTS, apiKey: undefined, create });
  await ai.write("chief", "s", "p");
  assert.deepEqual(
    seen.map((p) => p.output_config?.effort),
    ["medium", "medium", "low"],
  );
});

test("the swarm's finds are kept apart from your rules, so they never push yours out", () => {
  const ledger = new Ledger(":memory:");
  const draft = { side: "long" as const, conditions: [], holdDays: 1, stopAtr: 1, target1R: 2, summary: "s" };
  const base = { text: "t", draft, recipeId: "x", testedAt: "d", lines: [], verdict: "passed" as const };
  saveRule(ledger, { ...base, num: 1 });
  for (let k = 2; k < 40; k++) saveRule(ledger, { ...base, num: k, source: "swarm" });
  const saved = savedRules(ledger);
  assert.ok(
    saved.some((r) => r.num === 1),
    "yours stays",
  );
  assert.equal(saved.filter((r) => r.source === "swarm").length, RULES.maxSwarmSaved);
  noteSwarmTried(ledger, [{ summary: "a", verdict: "failed", why: "w" }]);
  assert.equal(swarmTried(ledger).length, 1);
});
