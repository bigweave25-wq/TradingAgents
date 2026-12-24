import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const SCRIPT = fileURLToPath(new URL("../../scripts/ai-spend.ts", import.meta.url));

/** Runs the script against a local log, with no token and no Telegram. */
function run(root: string, remote: string, ...args: string[]): string {
  const env = {
    PATH: process.env.PATH,
    HOME: root,
    RUNNER_TEMP: mkdtempSync(join(root, "run-")),
    AI_SPEND_REMOTE: remote,
  };
  return execFileSync(process.execPath, ["--disable-warning=ExperimentalWarning", SCRIPT, ...args], {
    env,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });
}

test("a spend log that can't be read pauses the AI call; a log that doesn't exist yet starts at $0", () => {
  const root = mkdtempSync(join(tmpdir(), "ai-spend-log-"));
  try {
    const check = (remote: string, need = "0.25") =>
      run(root, remote, "check", "--workflow", "grok-review", "--need", need);
    // Nothing at that address: the day's spending is unknown, so the answer is no.
    const lost = check(join(root, "missing.git"));
    assert.match(lost, /^allowed=no$/m);
    assert.match(lost, /could not be read, so grok-review skips its AI call/);
    assert.throws(
      () => run(root, join(root, "missing.git"), "record", "--workflow", "overseer", "--usd", "3"),
      "a cost that can't be logged fails loudly",
    );
    // A repository without the branch is a first run.
    const remote = join(root, "log.git");
    execFileSync("git", ["init", "-q", "--bare", remote]);
    assert.match(check(remote), /^allowed=yes$/m);
    // What is recorded is read back by the next run.
    run(root, remote, "record", "--workflow", "overseer", "--usd", "79", "--kind", "max");
    const after = check(remote, "3");
    assert.match(after, /^allowed=no$/m);
    assert.match(after, /\$79\.00 spent by the workflows/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
