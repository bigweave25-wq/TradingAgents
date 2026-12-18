import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { parse } from "yaml";
import {
  clean,
  dueList,
  issueBody,
  issueTitle,
  LABEL,
  marker,
  outcomeComment,
  parseEntries,
  parseOutcomes,
  readMarker,
} from "../../scripts/disagreements.ts";

const TODAY = "2026-12-20";
const good = {
  topic: "strategy",
  title: "Drop the gap-fade recipe",
  grok: "Gap-fade lost 6 of 8 trades; pause it.",
  claude: "Keep it in shadow: 8 trades is too few to tell.",
  evidence: "8 graded trades, avg -0.4R.",
  check: "After 30 graded trades, is avg R below zero?",
  due: "2027-02-15",
};

test("a well-formed entry is kept, cleaned and turned into an issue with both views", () => {
  const [e] = parseEntries(JSON.stringify([{ ...good, grok: "Ping @ryan  now\n<!-- x -->" }]), TODAY);
  assert.ok(e);
  assert.equal(e.grok, "Ping @\u200bryan now x", "no mention pings, no hidden comments, one line");
  assert.equal(issueTitle(e), "Disagreement (strategy): Drop the gap-fade recipe");
  const body = issueBody(e, "Grok weekly read #70");
  assert.ok(body.startsWith(marker(e)));
  assert.match(body, /Grok's view:\*\* Ping/);
  assert.match(body, /Claude's view \(decided\):\*\* Keep it in shadow/);
  assert.match(body, /How to tell who was right:\*\* After 30 graded trades/);
  assert.deepEqual(readMarker(body), { topic: "strategy", due: "2027-02-15" });
});

test("a bad entry logs nothing: unknown topic, bad or too-near date, missing view, too many", () => {
  const bad = (patch: Record<string, unknown>) => () =>
    parseEntries(JSON.stringify([{ ...good, ...patch }]), TODAY);
  assert.throws(bad({ topic: "vibes" }), /topic must be one of/);
  assert.throws(bad({ due: "soon" }), /YYYY-MM-DD/);
  assert.throws(bad({ due: "2026-12-22" }), /7 to 120 days/);
  assert.throws(bad({ due: "2027-12-20" }), /7 to 120 days/);
  assert.throws(bad({ grok: " " }), /grok is missing/);
  assert.throws(() => parseEntries(JSON.stringify(Array(6).fill(good)), TODAY), /at most 5/);
  assert.throws(() => parseEntries('{"topic":"risk"}', TODAY), /JSON array/);
});

test("long text is cut, so one entry can't flood an issue", () => {
  assert.equal(clean("x".repeat(700)).length, 600);
  const [e] = parseEntries(JSON.stringify([{ ...good, title: "t".repeat(200) }]), TODAY);
  assert.equal(e?.title.length, 90);
});

test("outcomes may close only the log's own open, due issues, with a fixed verdict", () => {
  const allowed = new Set([12]);
  const [o] = parseOutcomes(
    JSON.stringify([{ number: 12, verdict: "grok", why: "Avg R -0.3 over 31." }]),
    allowed,
  );
  assert.deepEqual(o, { number: 12, verdict: "grok", why: "Avg R -0.3 over 31." });
  assert.match(outcomeComment({ number: 12, verdict: "grok", why: "w" }), /Grok was right/);
  assert.match(outcomeComment({ number: 12, verdict: "both", why: "w" }), /both right/);
  assert.throws(
    () => parseOutcomes(JSON.stringify([{ number: 99, verdict: "grok", why: "w" }]), allowed),
    /not an open, due disagreement/,
  );
  assert.throws(
    () => parseOutcomes(JSON.stringify([{ number: 12, verdict: "me", why: "w" }]), allowed),
    /verdict must be one of/,
  );
});

test("only issues the log wrote, whose date has come, are due", () => {
  const issue = (number: number, body: string) => ({
    number,
    title: "t",
    body,
    user: { login: "github-actions[bot]" },
  });
  const due = dueList(
    [
      issue(1, marker({ topic: "risk", due: "2026-12-20" })),
      issue(2, marker({ topic: "risk", due: "2026-12-21" })),
      issue(3, "no marker"),
      issue(4, "<!-- disagreement topic:vibes due:2026-01-01 -->"),
    ],
    TODAY,
  );
  assert.deepEqual(
    due.map((i) => i.number),
    [1],
  );
});

interface Step {
  id?: string;
  run?: string;
  env?: Record<string, string>;
}
type Jobs = Record<
  string,
  { needs?: string; if?: string; permissions?: Record<string, string>; steps: Step[] }
>;
const workflow = readFileSync(new URL("../../.github/workflows/overseer.yml", import.meta.url), "utf8");
const jobs = (parse(workflow) as { jobs: Jobs }).jobs;

test("overseer.yml: Claude writes the log as files; only a job that can write issues posts it", () => {
  assert.deepEqual(jobs.review?.permissions, { contents: "read", issues: "read" });
  assert.match(workflow, /disagreements\.ts due > overseer-input\/disagreements-due\.md/);
  assert.match(workflow, /\.disagreements\.json/);
  assert.match(workflow, /\.disagreement-outcomes\.json/);
  const log = jobs.log;
  assert.equal(log?.needs, "review");
  assert.match(log?.if ?? "", /needs\.review\.outputs\.logged == 'yes'/);
  assert.deepEqual(log?.permissions, { issues: "write" }, "the log job can write issues and nothing else");
  assert.match(log?.steps.map((s) => s.run ?? "").join("\n") ?? "", /disagreements\.ts log/);
  assert.doesNotMatch(JSON.stringify(log), /secrets\.(ANTHROPIC|XAI)/, "no AI key in the log job");
  assert.equal(LABEL, "disagreement");
});
