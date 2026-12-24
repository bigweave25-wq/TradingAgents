import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";

/**
 * The gate: one command that runs the free checks and says only PASS, or which check failed and why.
 *
 *   npm run -s gate             run the checks
 *   npm run -s gate -- --push   run the checks, and push this branch only if they all pass
 *
 * An AI session that runs the checks one by one reads hundreds of lines of passing output. This prints one
 * line when all is well, so a session spends its attention on what is broken. `.claude/settings.json` denies
 * `git push` to Claude Code, which makes this the way it pushes. GitHub runs the same checks, and the Python
 * tests, again on every pull request. Uses Node's own modules only.
 */

export interface Check {
  name: string;
  command: string;
  args: string[];
}

export interface Result {
  name: string;
  ok: boolean;
  output: string;
}

export const CHECKS: Check[] = [
  { name: "typecheck", command: "npm", args: ["run", "-s", "typecheck"] },
  { name: "lint", command: "npm", args: ["run", "-s", "lint"] },
  { name: "desk tests", command: "npm", args: ["run", "-s", "test:desk"] },
];

/** The most lines shown for one failed check. */
export const MAX_LINES = 40;

/** Only the failing tests from Node's test output (TAP), or null when it holds none. */
export function failedTests(output: string): string | null {
  const kept: string[] = [];
  let inside = false;
  for (const line of output.split("\n")) {
    if (/^\s*not ok \d+/.test(line)) inside = true;
    else if (/^\s*(ok \d+|# Subtest: |\d+\.\.\d+)/.test(line)) inside = false;
    // Leave out the test runner's own lines, which never say what broke.
    const noise = /^\s*(---|\.\.\.|duration_ms: .*|type: .*|.*\(node:internal\/.*)$/.test(line);
    if (inside && !noise) kept.push(line);
  }
  return kept.length ? kept.join("\n") : null;
}

/** What to show for a failed check: its failing tests, or else the end of its output, kept short. */
export function excerpt(output: string): string {
  const tests = failedTests(output);
  const lines = (tests ?? output).trimEnd().split("\n");
  if (lines.length <= MAX_LINES) return lines.join("\n");
  const left = `(${lines.length - MAX_LINES} more lines)`;
  // The first failing tests matter most; a tool that isn't a test runner sums up at the end.
  return tests
    ? [...lines.slice(0, MAX_LINES), left].join("\n")
    : [left, ...lines.slice(-MAX_LINES)].join("\n");
}

export function report(results: Result[]): string {
  const failed = results.filter((r) => !r.ok);
  if (results.length > 0 && failed.length === 0) return "PASS";
  return failed.map((r) => `FAIL ${r.name}\n${excerpt(r.output)}`).join("\n\n") || "FAIL no checks ran";
}

/** Why this branch can't be pushed, or null when it can. */
export function pushProblem(branch: string, status: string): string | null {
  if (branch === "") return "not on a branch";
  if (branch === "main" || branch === "master") return `never push to ${branch}: make a branch first`;
  if (status.trim() !== "") return "commit your changes first, so that what was checked is what gets pushed";
  return null;
}

const root = fileURLToPath(new URL("..", import.meta.url));

function run(check: Check): Promise<Result> {
  return new Promise((resolve) => {
    let output = "";
    const child = spawn(check.command, check.args, { cwd: root, stdio: ["ignore", "pipe", "pipe"] });
    const add = (chunk: Buffer) => {
      output += chunk.toString();
    };
    child.stdout.on("data", add);
    child.stderr.on("data", add);
    child.on("error", (error) => resolve({ name: check.name, ok: false, output: error.message }));
    child.on("close", (code) => resolve({ name: check.name, ok: code === 0, output }));
  });
}

function git(...args: string[]): { ok: boolean; output: string } {
  const done = spawnSync("git", args, { cwd: root, encoding: "utf8" });
  return { ok: done.status === 0, output: `${done.stdout ?? ""}${done.stderr ?? ""}`.trim() };
}

async function main(args: string[]): Promise<number> {
  const push = args.includes("--push");
  if (args.some((a) => a !== "--push")) {
    console.error("usage: npm run -s gate [-- --push]");
    return 1;
  }
  if (!existsSync(new URL("../node_modules", import.meta.url))) {
    console.log("FAIL the packages aren't installed: run npm run ci:install first");
    return 1;
  }
  const branch = git("branch", "--show-current").output;
  const head = git("rev-parse", "HEAD").output;
  const before = push ? pushProblem(branch, git("status", "--porcelain").output) : null;
  if (before) {
    console.log(`FAIL not pushed: ${before}`);
    return 1;
  }

  const results = await Promise.all(CHECKS.map(run));
  console.log(report(results));
  if (results.some((r) => !r.ok)) return 1;
  if (!push) return 0;

  // The checks take a while: push only the commit they ran on.
  if (git("rev-parse", "HEAD").output !== head || git("status", "--porcelain").output !== "") {
    console.log("FAIL not pushed: the files changed while the checks ran");
    return 1;
  }
  const pushed = git("push", "-u", "origin", `${head}:refs/heads/${branch}`);
  console.log(pushed.ok ? `pushed ${branch}` : `FAIL not pushed\n${excerpt(pushed.output)}`);
  return pushed.ok ? 0 : 1;
}

// Run only when started directly, so the tests can import the pieces above.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  process.exitCode = await main(process.argv.slice(2));
