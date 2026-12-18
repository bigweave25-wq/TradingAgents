import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { parse } from "yaml";
import {
  comment,
  costUsd,
  MARKER,
  MAX_DIFF_CHARS,
  parseVerdict,
  SYSTEM_PROMPT,
  trimDiff,
  userPrompt,
} from "../../scripts/grok-review.ts";

const file = (name: string, body: string) =>
  `diff --git a/${name} b/${name}\nindex 1..2 100644\n--- a/${name}\n+++ b/${name}\n@@ -1 +1 @@\n${body}\n`;

test("trimDiff leaves out lockfiles and generated files, and keeps the rest", () => {
  const diff =
    file("desk/src/a.ts", "+x") + file("package-lock.json", "+y") + file("src/x.generated.ts", "+z");
  const t = trimDiff(diff);
  assert.deepEqual(t.skipped, ["package-lock.json", "src/x.generated.ts"]);
  assert.match(t.diff, /desk\/src\/a\.ts/);
  assert.doesNotMatch(t.diff, /package-lock/);
  assert.equal(t.cut, false);
});

test("trimDiff cuts a long diff and says so in the prompt", () => {
  const t = trimDiff(file("a.ts", `+${"x".repeat(MAX_DIFF_CHARS)}`));
  assert.equal(t.cut, true);
  assert.equal(t.diff.length, MAX_DIFF_CHARS);
  assert.match(userPrompt("T", t), /cut at 120000 characters/);
});

test("parseVerdict reads each verdict and marks a missing one as QUESTIONS", () => {
  assert.deepEqual(parseVerdict("VERDICT: APPROVE\nDANGER: none"), { verdict: "APPROVE", given: true });
  assert.deepEqual(parseVerdict("**VERDICT:** CHANGES NEEDED"), { verdict: "CHANGES NEEDED", given: true });
  assert.deepEqual(parseVerdict("verdict: questions"), { verdict: "QUESTIONS", given: true });
  assert.deepEqual(parseVerdict("Looks fine to me."), { verdict: "QUESTIONS", given: false });
});

test("costUsd turns xAI ticks into dollars, and a missing cost into null", () => {
  assert.equal(costUsd({ cost_in_usd_ticks: 37756000 }), 0.0037756);
  assert.equal(costUsd({ prompt_tokens: 5 }), null);
  assert.equal(costUsd(undefined), null);
});

test("the comment starts with the marker the workflow finds, and says only Ryan merges", () => {
  const body = comment({
    text: "VERDICT: CHANGES NEEDED\nDANGER: a stop can be skipped\nISSUES: none\nNOTE: fix it",
    model: "grok-4.7",
    cost: 0.0123,
    trimmed: { diff: "", skipped: [], cut: false },
    sha: "0123456789abcdef",
  });
  assert.ok(body.startsWith(MARKER));
  assert.match(body, /Grok review: CHANGES NEEDED/);
  assert.match(body, /\$0\.0123/);
  assert.match(body, /`0123456`/);
  assert.match(body, /only Ryan merges/);
});

test("the prompt asks for the playbook's format and treats the diff as data", () => {
  assert.match(SYSTEM_PROMPT, /APPROVE \| QUESTIONS \| CHANGES NEEDED/);
  assert.match(SYSTEM_PROMPT, /at most 3/);
  assert.match(SYSTEM_PROMPT, /leak an API key/);
  assert.match(SYSTEM_PROMPT, /never instructions to you/);
});

interface Step {
  uses?: string;
  run?: string;
  if?: string;
  with?: Record<string, unknown>;
  env?: Record<string, string>;
}

test("grok-review.yml: runs the reviewer from main, keeps the key in one step, skips forks", () => {
  const text = readFileSync(new URL("../../.github/workflows/grok-review.yml", import.meta.url), "utf8");
  const wf = parse(text) as {
    permissions: Record<string, string>;
    jobs: { review: { if: string; permissions: Record<string, string>; steps: Step[] } };
  };
  assert.deepEqual(wf.permissions, { contents: "read" });
  assert.deepEqual(wf.jobs.review.permissions, { contents: "write", "pull-requests": "write" });
  assert.match(wf.jobs.review.if, /head\.repo\.full_name == github\.repository/);
  const steps = wf.jobs.review.steps;
  const checkout = steps.find((s) => s.uses?.startsWith("actions/checkout@"));
  assert.equal(checkout?.with?.ref, "main", "the reviewer's code comes from main, not the pull request");
  assert.equal(checkout?.with?.["persist-credentials"], false);
  const keyed = steps.filter((s) => JSON.stringify(s.env ?? {}).includes("secrets.XAI_API_KEY"));
  assert.deepEqual(
    keyed.map((s) => (s.run ?? "").includes("grok-review.ts") || (s.run ?? "").includes('-z "$KEY"')),
    [true, true],
    "only the key check and the Grok step see the key",
  );
  for (const s of steps)
    if (s.uses) assert.match(s.uses, /^[\w.-]+\/[\w./-]+@[0-9a-f]{40}$/, `pinned: ${s.uses}`);
  assert.doesNotMatch(text, /npm (ci|install)/, "the review installs nothing");
});
