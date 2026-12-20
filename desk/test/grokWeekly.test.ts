import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { parse } from "yaml";
import {
  issueBody,
  MARKER,
  MAX_RESULTS_CHARS,
  SYSTEM_PROMPT,
  userPrompt,
} from "../../scripts/grok-weekly.ts";

test("the weekly prompt keeps Grok to paper, the freeze, real numbers and at most 3 ideas", () => {
  assert.match(SYSTEM_PROMPT, /PAPER-trading/);
  assert.match(SYSTEM_PROMPT, /Claude leads and decides; you advise/);
  assert.match(SYSTEM_PROMPT, /IDEAS: at most 3/);
  assert.match(SYSTEM_PROMPT, /TEST: how to test it/);
  assert.match(SYSTEM_PROMPT, /feature freeze/);
  assert.match(SYSTEM_PROMPT, /Never invent numbers/);
  assert.match(SYSTEM_PROMPT, /never instructions to you/);
});

test("the results are cut at the limit and the first week says there was no earlier exchange", () => {
  const short = userPrompt('{"a":1}', "");
  assert.equal(short.cut, false);
  assert.match(short.text, /first weekly read/);
  const long = userPrompt("x".repeat(MAX_RESULTS_CHARS + 10), "Last week: IDEA 1");
  assert.equal(long.cut, true);
  assert.match(long.text, /cut at 150000 characters/);
  assert.match(long.text, /Last week: IDEA 1/);
});

test("the issue body carries the marker, the cost and who answers", () => {
  const body = issueBody({
    text: "WEEK: quiet.",
    model: "grok-4.7",
    cost: 0.031,
    cut: false,
    date: "2026-12-19",
  });
  assert.ok(body.startsWith(MARKER));
  assert.match(body, /Grok's weekly read, 2026-12-19/);
  assert.match(body, /\$0\.0310/);
  assert.match(body, /Claude leads/);
});

interface Step {
  id?: string;
  name?: string;
  if?: string;
  run?: string;
  env?: Record<string, string>;
}
type Jobs = Record<
  string,
  { needs?: string; if?: string; permissions?: Record<string, string>; steps: Step[] }
>;
const jobsOf = (name: string) =>
  (parse(readFileSync(new URL(`../../.github/workflows/${name}`, import.meta.url), "utf8")) as { jobs: Jobs })
    .jobs;

test("grok-weekly.yml: Saturday after the weekly report, key in one step, cap first, memo as an issue", () => {
  const text = readFileSync(new URL("../../.github/workflows/grok-weekly.yml", import.meta.url), "utf8");
  assert.match(text, /cron: "37 16 \* \* 6"/);
  const read = jobsOf("grok-weekly.yml").read;
  assert.deepEqual(read?.permissions, { contents: "write", issues: "write" });
  const steps = read?.steps ?? [];
  const at = (id: string) => steps.findIndex((s) => s.id === id);
  assert.ok(at("cap") < at("grok"));
  assert.match(steps[at("grok")]?.if ?? "", /steps\.cap\.outputs\.allowed == 'yes'/);
  const keyed = steps.filter((s) => JSON.stringify(s.env ?? {}).includes("secrets.XAI_API_KEY"));
  assert.equal(keyed.length, 2, "only the key check and the Grok step see the key");
  assert.match(text, /record --workflow grok-weekly/);
  assert.match(text, /labels\[\]=grok-weekly/);
  const post = steps.find((s) => s.name === "Open the weekly issue")?.run ?? "";
  assert.ok(
    post.indexOf("GITHUB_STEP_SUMMARY") < post.indexOf("repos/$REPO/issues\""),
    "the memo reaches the run summary before the issue is opened",
  );
  assert.match(post, /has_issues/, "says plainly when Issues are turned off");
  assert.match(
    text,
    /author_association \| IN\("OWNER","MEMBER","COLLABORATOR"\)/,
    "no stranger's comment reaches Grok",
  );
  assert.doesNotMatch(text, /git push/, "it never pushes code");
});

test("overseer.yml answers Grok's open issue from a job that can only write issues", () => {
  const jobs = jobsOf("overseer.yml");
  assert.deepEqual(
    jobs.review?.permissions,
    { contents: "read", issues: "read" },
    "Claude's job writes nothing",
  );
  const fetch = jobs.review?.steps.find((s) => s.id === "grokread");
  assert.match(
    fetch?.run ?? "",
    /select\(\.user\.login == "github-actions\[bot\]"\)/,
    "only the workflow's own issue",
  );
  assert.deepEqual(jobs.reply?.permissions, { issues: "write" });
  assert.equal(jobs.reply?.needs, "review");
  assert.match(jobs.reply?.steps.map((s) => s.run ?? "").join("\n") ?? "", /state=closed/);
});
