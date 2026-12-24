import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type Anthropic from "@anthropic-ai/sdk";
import { caseAgainst } from "../src/agents/ivan.ts";
import { AI_DEFAULTS, AiDesk, type CreateFn, KEEP_ANSWERS_DAYS, monthSpend } from "../src/agents/seats.ts";
import { draftRules } from "../src/agents/swarm.ts";
import { Ledger } from "../src/core/db.ts";
import type { AiSettings, Proposal } from "../src/core/types.ts";

// What each AI seat was asked and said is kept word for word in the private ledger, and changes nothing
// else. Every question and answer here is made up.

const NOW = new Date("2026-12-24T15:00:00Z");
const ALL = "2000-01-01T00:00:00Z";

const says =
  (text: string, stop = "end_turn"): CreateFn =>
  async () =>
    ({
      stop_reason: stop,
      content: text ? [{ type: "text", text }] : [],
      usage: { input_tokens: 1_000, output_tokens: 100 },
    }) as unknown as Anthropic.Message;

function desk(create: CreateFn, now = NOW, ledger = new Ledger(":memory:"), swarm = false) {
  const settings: AiSettings = { ...AI_DEFAULTS };
  if (swarm) settings.swarm = { enabled: true, monthlyBudgetUsd: 50, rulesPerNight: 8 };
  return { ledger, ai: new AiDesk({ ledger, settings, apiKey: undefined, create, now: () => now }) };
}

test("a seat's exact question and answer are kept, and the seat gets the same answer as before", async () => {
  const { ledger, ai } = desk(says("  Take it.\nTwo reasons.  "));
  assert.equal(await ai.write("week", "You are Wes.", "Idea: buy ABC"), "Take it.\nTwo reasons.");
  const [saved, ...rest] = ledger.aiAnswers(ALL);
  assert.equal(rest.length, 0);
  assert.match(saved?.instructions ?? "", /^You are Wes\.\n\nHouse rules:/);
  assert.deepEqual(
    { ...saved, instructions: "" },
    {
      at: "2026-12-24T15:00:00.000Z",
      seat: "week",
      model: AI_DEFAULTS.model,
      instructions: "",
      question: "Idea: buy ABC",
      answer: "  Take it.\nTwo reasons.  ",
      problem: null,
    },
  );
  assert.equal(monthSpend(ledger, NOW).calls, 1);
});

test("declined, cut-off, empty and failed calls are kept with what went wrong", async () => {
  const fails: CreateFn = async () => {
    throw Object.assign(new Error("key sk-secret is wrong"), { status: 401 });
  };
  const cases: [CreateFn, string, string][] = [
    [says("No.", "refusal"), "No.", "declined to answer"],
    [says("Half an ans", "max_tokens"), "Half an ans", "cut off"],
    [says(""), "", "empty answer"],
    [fails, "", "HTTP 401 Error"],
  ];
  for (const [create, answer, problem] of cases) {
    const { ledger, ai } = desk(create);
    await ai.write("chief", "s", "q");
    const saved = ledger.aiAnswers(ALL);
    assert.deepEqual(
      saved.map((a) => [a.answer, a.problem]),
      [[answer, problem]],
    );
    assert.doesNotMatch(JSON.stringify(saved), /sk-secret/);
  }
});

test("Ivan's and the swarm's own calls are kept too", async () => {
  const plan = {
    id: "p1",
    symbol: "ABC",
    side: "long",
    entryLow: 10,
    entryHigh: 10.2,
    stop: 9.5,
    target1: 11,
    target2: 12,
    why: "made up",
    atr: 0.5,
    lastClose: 10,
    avgVolume: 2_000_000,
  } as unknown as Proposal;
  const reply = '{"verdict":"caution","case":"Thin volume."}';
  const { ledger, ai } = desk(says(reply));
  const verdict = await caseAgainst(plan, [], null, {
    apiKey: undefined,
    model: "m",
    create: says(reply),
    budget: ai.budget("ivan"),
  });
  assert.deepEqual(verdict, { verdict: "caution", case: "Thin volume." });
  const [ivan] = ledger.aiAnswers(ALL);
  assert.deepEqual([ivan?.seat, ivan?.answer, ivan?.problem], ["ivan", reply, null]);
  assert.match(ivan?.question ?? "", /^Plan: buy ABC between 10\.00 and 10\.20/);

  const swarm = desk(says('{"rules":[]}'), NOW, undefined, true);
  await draftRules([], 2, {
    create: swarm.ai.caller("swarm"),
    model: "m",
    budget: swarm.ai.budget("swarm"),
  });
  assert.deepEqual(
    swarm.ledger.aiAnswers(ALL).map((a) => [a.seat, a.answer]),
    [["swarm", '{"rules":[]}']],
  );
});

test("a seat that makes no call leaves nothing", async () => {
  const ledger = new Ledger(":memory:");
  const ai = new AiDesk({ ledger, settings: AI_DEFAULTS, apiKey: undefined, now: () => NOW });
  assert.equal(await ai.write("chief", "s", "q"), null);
  assert.deepEqual(ledger.aiAnswers(ALL), []);
});

test("a save that fails never stops the seat, and the log line holds no question or answer", async (t) => {
  const { ledger, ai } = desk(says("Fine."));
  ledger.db.exec("DROP TABLE ai_answers");
  const warned: string[] = [];
  t.mock.method(console, "warn", (line: string) => warned.push(line));
  assert.equal(await ai.write("chief", "s", "private question"), "Fine.");
  assert.equal(monthSpend(ledger, NOW).calls, 1);
  assert.equal(warned.length, 1);
  assert.match(warned[0] ?? "", /An AI answer \(chief\) wasn't saved/);
  assert.doesNotMatch(warned[0] ?? "", /private question|Fine\./);
});

test("answers older than the limit are dropped, and an older ledger gets the table", async () => {
  const ledger = new Ledger(":memory:");
  const day = 86_400_000;
  for (const back of [KEEP_ANSWERS_DAYS + 1, KEEP_ANSWERS_DAYS - 1, 0]) {
    const { ai } = desk(says(`${back} days back`), new Date(NOW.getTime() - back * day), ledger);
    await ai.write("chief", "s", "q");
  }
  assert.deepEqual(
    ledger.aiAnswers(ALL).map((a) => a.answer),
    ["0 days back", `${KEEP_ANSWERS_DAYS - 1} days back`],
  );
});

test("only the seats write them and only the answers command reads them", () => {
  const root = join(import.meta.dirname, "..", "src");
  const users = (word: RegExp) =>
    readdirSync(root, { recursive: true })
      .map(String)
      .filter((f) => f.endsWith(".ts") && word.test(readFileSync(join(root, f), "utf8")))
      .map((f) => f.replaceAll("\\", "/"))
      .sort();
  assert.deepEqual(users(/ai_answers/), ["core/db.ts"]);
  assert.deepEqual(users(/\.saveAiAnswer\(/), ["agents/seats.ts"]);
  assert.deepEqual(users(/\.aiAnswers\(/), ["cli.ts"]);
  const cli = readFileSync(join(root, "cli.ts"), "utf8");
  const command = cli.slice(cli.indexOf("function answers("));
  assert.match(command.slice(0, 300), /if \(process\.env\.GITHUB_ACTIONS\)\s+throw new ConfigError/);
});
