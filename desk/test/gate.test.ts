import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { CHECKS, excerpt, failedTests, MAX_LINES, pushProblem, report } from "../../scripts/gate.ts";

const root = new URL("../../", import.meta.url);
const read = (path: string) => readFileSync(new URL(path, root), "utf8");

const TAP = [
  "TAP version 13",
  "# Subtest: keeps the daily stop",
  "ok 1 - keeps the daily stop",
  "  ---",
  "  duration_ms: 1.2",
  "  ...",
  "# Subtest: caps the ideas",
  "not ok 2 - caps the ideas",
  "  ---",
  "  duration_ms: 0.8",
  "  type: 'test'",
  "  error: |-",
  "    6 !== 5",
  "  stack: |-",
  "    Test.run (node:internal/test_runner/test:1047:25)",
  "  ...",
  "1..2",
  "# tests 2",
  "# fail 1",
].join("\n");

test("a clean run says PASS and nothing else", () => {
  const results = CHECKS.map((c) => ({ name: c.name, ok: true, output: "hundreds of lines" }));
  assert.equal(report(results), "PASS");
  assert.notEqual(report([]), "PASS", "nothing checked is not a pass");
});

test("a failed run names the check and shows only the failing test", () => {
  const text = report([
    { name: "lint", ok: true, output: "Checked 300 files" },
    { name: "desk tests", ok: false, output: TAP },
  ]);
  assert.match(text, /^FAIL desk tests\nnot ok 2 - caps the ideas\n/);
  assert.match(text, /6 !== 5/);
  assert.doesNotMatch(text, /PASS|Checked 300|keeps the daily stop|duration_ms|node:internal|# tests/);
});

test("other tools' errors show the end of their output, and long output is cut", () => {
  assert.equal(failedTests("src/a.ts(1,2): error TS2322"), null);
  assert.equal(excerpt("src/a.ts(1,2): error TS2322\n"), "src/a.ts(1,2): error TS2322");
  const long = Array.from({ length: 100 }, (_, i) => `line ${i}`).join("\n");
  assert.equal(excerpt(long).split("\n").length, MAX_LINES + 1);
  assert.match(excerpt(long), /^\(60 more lines\)\nline 60\n[\s\S]*line 99$/);
});

test("the gate never pushes main, a detached commit or work that isn't committed", () => {
  assert.equal(pushProblem("claude/fix", ""), null);
  assert.match(pushProblem("main", "") ?? "", /never push to main/);
  assert.match(pushProblem("master", "") ?? "", /never push to master/);
  assert.match(pushProblem("", "") ?? "", /not on a branch/);
  assert.match(pushProblem("claude/fix", " M desk/src/cli.ts\n") ?? "", /commit your changes first/);
});

test("the gate runs scripts that exist, the same ones GitHub runs", () => {
  const { scripts } = JSON.parse(read("package.json")) as { scripts: Record<string, string> };
  assert.equal(scripts.gate, "node --disable-warning=ExperimentalWarning scripts/gate.ts");
  const workflows = read(".github/workflows/build.yml") + read(".github/workflows/tests.yml");
  for (const { args } of CHECKS) {
    const name = args.at(-1) ?? "";
    assert.ok(scripts[name], `package.json has ${name}`);
    assert.match(workflows, new RegExp(`npm run (-s )?${name}\\b`), `GitHub runs ${name}`);
  }
});

test("Claude Code can't push except through the gate", () => {
  const { permissions } = JSON.parse(read(".claude/settings.json")) as { permissions: { deny: string[] } };
  for (const rule of [
    "Bash(git push *)",
    "Bash(git -C * push)",
    "Bash(git -C * push *)",
    "Bash(git -c * push)",
    "Bash(git -c * push *)",
    "mcp__*__push_files",
    "mcp__*__create_or_update_file",
  ])
    assert.ok(permissions.deny.includes(rule), rule);
});
