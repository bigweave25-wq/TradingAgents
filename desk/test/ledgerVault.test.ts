import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

/**
 * The ledger vault script (.github/scripts/ledger-vault.sh): the desk's saved ledger between runs.
 * Made-up files in a temp folder only: no network, no secrets, no repository files touched.
 */
const script = new URL("../../.github/scripts/ledger-vault.sh", import.meta.url).pathname;

function run(cwd: string, args: string[], passphrase: string | undefined) {
  const env: NodeJS.ProcessEnv = { PATH: process.env.PATH };
  if (passphrase !== undefined) env.PASSPHRASE = passphrase;
  return spawnSync("bash", [script, ...args], { cwd, env, encoding: "utf8" });
}

function withLedger(fn: (dir: string) => void) {
  const dir = mkdtempSync(join(tmpdir(), "vault-"));
  try {
    mkdirSync(join(dir, "desk/data"), { recursive: true });
    writeFileSync(join(dir, "desk/data/ledger.json"), '{"fills":["made up"]}');
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("a saved ledger opens with the passphrase it was saved with", () => {
  withLedger((dir) => {
    assert.equal(run(dir, ["pack"], "one").status, 0);
    rmSync(join(dir, "desk/data"), { recursive: true });
    const r = run(dir, ["unpack"], "one");
    assert.equal(r.status, 0, r.stderr);
    assert.equal(readFileSync(join(dir, "desk/data/ledger.json"), "utf8"), '{"fills":["made up"]}');
  });
});

test("the desk's ledger that cannot be opened is set aside loudly and the run starts empty", () => {
  withLedger((dir) => {
    assert.equal(run(dir, ["pack"], "old passphrase").status, 0);
    rmSync(join(dir, "desk/data"), { recursive: true });
    const r = run(dir, ["unpack"], "new passphrase");
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /::warning::.*NEW, EMPTY paper ledger/);
    assert.equal(
      existsSync(join(dir, "desk/data/ledger.json")),
      false,
      "nothing of the old ledger comes back",
    );
    assert.ok(existsSync(join(dir, "desk/vault/ledger.tar.gz.enc.unreadable")), "the old copy is set aside");
    assert.equal(existsSync(join(dir, "desk/vault/ledger.tar.gz.enc")), false);
    // and the run can then save a ledger under the new passphrase, which opens again
    mkdirSync(join(dir, "desk/data"), { recursive: true });
    writeFileSync(join(dir, "desk/data/ledger.json"), '{"fills":[]}');
    assert.equal(run(dir, ["pack"], "new passphrase").status, 0);
    rmSync(join(dir, "desk/data"), { recursive: true });
    assert.equal(run(dir, ["unpack"], "new passphrase").status, 0);
    assert.equal(readFileSync(join(dir, "desk/data/ledger.json"), "utf8"), '{"fills":[]}');
  });
});

test("the quant desk's folders still stop the run when they cannot be opened", () => {
  withLedger((dir) => {
    mkdirSync(join(dir, "desk/quant-state"), { recursive: true });
    writeFileSync(join(dir, "desk/quant-state/state.json"), "{}");
    assert.equal(run(dir, ["pack", "desk/quant-state", "desk/quant-vault"], "old").status, 0);
    const r = run(dir, ["unpack", "desk/quant-state", "desk/quant-vault"], "new");
    assert.notEqual(r.status, 0);
    assert.match(r.stdout, /::error::/);
    assert.ok(
      existsSync(join(dir, "desk/quant-vault/ledger.tar.gz.enc")),
      "the quant copy is left where it is",
    );
  });
});

test("a missing passphrase is still an error, never a fresh start", () => {
  withLedger((dir) => {
    assert.equal(run(dir, ["pack"], "one").status, 0);
    const r = run(dir, ["unpack"], undefined);
    assert.notEqual(r.status, 0);
    assert.match(r.stdout, /::error::.*LEDGER_BACKUP_PASSPHRASE is not set/);
    assert.ok(existsSync(join(dir, "desk/vault/ledger.tar.gz.enc")));
  });
});
