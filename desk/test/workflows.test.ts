import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { parse } from "yaml";

/**
 * The workflow files the desk depends on. A cron string is written twice in desk.yml: once to start the
 * run and once to pick its command. A mismatch silently ran "telegram check" and still showed green.
 */
const root = new URL("../../", import.meta.url);
const workflow = (name: string) =>
  parse(readFileSync(new URL(`.github/workflows/${name}`, root), "utf8")) as Record<string, unknown>;

interface DeskYml {
  on: { schedule: { cron: string }[] };
  jobs: { desk: { steps: { id?: string; env?: Record<string, string> }[] } };
}

test("every schedule in desk.yml picks its command exactly once, and every command's schedule exists", () => {
  const desk = workflow("desk.yml") as unknown as DeskYml;
  const crons = desk.on.schedule.map((s) => s.cron);
  assert.equal(new Set(crons).size, crons.length, "no schedule is listed twice");
  const run = desk.jobs.desk.steps.find((s) => s.id === "run");
  const command = run?.env?.COMMAND ?? "";
  const named = [...command.matchAll(/github\.event\.schedule == '([^']+)'/g)].map((m) => m[1] ?? "");
  assert.ok(named.length > 0, "the COMMAND mapping names schedules");
  for (const cron of crons)
    assert.equal(
      named.filter((n) => n === cron).length,
      1,
      `schedule "${cron}" must appear once in COMMAND, or it falls through to telegram check`,
    );
  for (const n of named) assert.ok(crons.includes(n), `COMMAND names "${n}", which is not a schedule`);
});

test("the summer opening check has its own run, mapped to the intraday scan", () => {
  const desk = workflow("desk.yml") as unknown as DeskYml;
  assert.ok(desk.on.schedule.some((s) => s.cron === "26 13 * * 1-5"));
  const command = desk.jobs.desk.steps.find((s) => s.id === "run")?.env?.COMMAND ?? "";
  assert.match(
    command,
    /\(github\.event\.schedule == '3,33 8-11 \* \* 1-5'[^)]*'26 13 \* \* 1-5'[^)]*\) && 'intraday'/,
  );
});

test("desk.yml reads the SEC contact email from a secret or a variable, and its comments match", () => {
  const text = readFileSync(new URL(".github/workflows/desk.yml", root), "utf8");
  assert.match(
    text,
    /SEC_CONTACT_EMAIL: \$\{\{ secrets\.SEC_CONTACT_EMAIL \|\| vars\.SEC_CONTACT_EMAIL \}\}/,
  );
  assert.doesNotMatch(text, /none is cancelled/, "GitHub cancels a waiting run when a newer one queues");
  assert.doesNotMatch(text, /capped at \$100/, "the AI cap is $500 a month");
  assert.ok(!existsSync(new URL(".github/workflows/schedule-test.yml", root)), "the schedule test is done");
});

test("CI runs the desk tests and the bridge tests on every pull request and push to main", () => {
  const ci = workflow("tests.yml") as {
    on: { push: { branches: string[] }; pull_request: unknown };
    jobs: Record<string, { steps: { run?: string }[] }>;
  };
  assert.deepEqual(ci.on.push.branches, ["main"]);
  assert.ok("pull_request" in ci.on);
  const runs = Object.values(ci.jobs).flatMap((j) => j.steps.map((s) => s.run ?? ""));
  assert.ok(runs.some((r) => r.includes("npm ci")));
  assert.ok(
    runs.some((r) => r.includes("desk/test/guard.test.ts")),
    "the paper-only guard test",
  );
  assert.ok(runs.some((r) => r.includes("npm run -s test:desk")));
  assert.ok(runs.some((r) => r.includes("pip install -r desk/broker/requirements.txt pytest")));
  assert.ok(runs.some((r) => r.includes("pytest -q desk/broker/tests")));
});
