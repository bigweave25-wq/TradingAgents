import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { marker } from "../../scripts/disagreements.ts";
import { type Closed, lean, MIN_DECIDED, render, tally, toClosed } from "../../scripts/scorecard.ts";

const issue = (over: Partial<Parameters<typeof toClosed>[0]> = {}) => ({
  number: 1,
  state: "closed",
  body: `${marker({ topic: "risk", due: "2027-01-10" })}\nviews`,
  user: { login: "github-actions[bot]" },
  labels: [{ name: "disagreement" }, { name: "right:grok" }],
  ...over,
});

test("only the log's own closed issues with one clear verdict count", () => {
  assert.deepEqual(toClosed(issue()), { topic: "risk", verdict: "grok" });
  assert.equal(toClosed(issue({ state: "open" })), undefined, "still open");
  assert.equal(toClosed(issue({ user: { login: "stranger" } })), undefined, "a stranger's look-alike");
  assert.equal(toClosed(issue({ body: "no marker" })), undefined);
  assert.equal(
    toClosed(issue({ labels: [{ name: "disagreement" }] })),
    undefined,
    "closed without a verdict",
  );
  assert.equal(
    toClosed(issue({ labels: [{ name: "right:grok" }, { name: "right:claude" }] })),
    undefined,
    "two verdicts after a hand edit: neither counts",
  );
});

test("the weight starts even, moves with wins, and ignores both and neither", () => {
  const many = (topic: Closed["topic"], verdict: Closed["verdict"], n: number) =>
    Array.from({ length: n }, () => ({ topic, verdict }));
  const rows = tally([
    ...many("risk", "grok", 6),
    ...many("risk", "claude", 2),
    ...many("strategy", "grok", 1),
    ...many("data", "both", 9),
  ]);
  const risk = rows.find((r) => r.topic === "risk");
  assert.equal(risk?.decided, 8);
  assert.equal(risk?.grokWeight, 7 / 10);
  assert.match(lean(risk as never), /lean toward Grok \(weight 0\.70\)/);
  const strategy = rows.find((r) => r.topic === "strategy");
  assert.equal(strategy?.grokWeight, 2 / 3, "one win moves it, but not to 1");
  assert.match(lean(strategy as never), new RegExp(`too few to lean \\(1 of ${MIN_DECIDED} needed\\)`));
  const data = rows.find((r) => r.topic === "data");
  assert.equal(data?.decided, 0, "both-right results don't say who is better");
  assert.equal(data?.grokWeight, 0.5);
  const even = tally([...many("code", "grok", 3), ...many("code", "claude", 3)]).find(
    (r) => r.topic === "code",
  );
  assert.equal(lean(even as never), "even");
  const claude = tally(many("process", "claude", 5)).find((r) => r.topic === "process");
  assert.match(lean(claude as never), /lean toward Claude \(weight 0\.86\)/);
});

test("the table lists every topic and says plainly when nothing is settled", () => {
  const empty = render(tally([]), 2);
  assert.match(empty, /No disagreements settled yet \(2 open\)/);
  for (const t of ["strategy", "risk", "data", "code", "process"])
    assert.match(empty, new RegExp(`\\| ${t} \\|`));
  assert.match(
    render(tally([{ topic: "risk", verdict: "neither" }]), 0),
    /1 disagreement settled, 0 still open/,
  );
});

test("the scorecard reaches Grok's prompt, the weekly issue and Claude's review", () => {
  const weekly = readFileSync(new URL("../../.github/workflows/grok-weekly.yml", import.meta.url), "utf8");
  assert.match(weekly, /scripts\/scorecard\.ts > "\$RUNNER_TEMP\/scorecard\.md"/);
  assert.match(weekly, /TEAM SCORECARD:/);
  assert.match(weekly, /cat "\$RUNNER_TEMP\/scorecard\.md"; \} >> "\$RUNNER_TEMP\/grok-weekly\.md"/);
  const overseer = readFileSync(new URL("../../.github/workflows/overseer.yml", import.meta.url), "utf8");
  assert.match(overseer, /scripts\/scorecard\.ts > overseer-input\/scorecard\.md/);
  assert.match(overseer, /weigh Grok's ideas on that topic more seriously/);
});
