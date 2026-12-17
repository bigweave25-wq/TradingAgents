import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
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

test("the desk's ledger that cannot be opened stops with exit 3 and leaves the saved copy alone", () => {
  withLedger((dir) => {
    assert.equal(run(dir, ["pack"], "old passphrase").status, 0);
    rmSync(join(dir, "desk/data"), { recursive: true });
    const r = run(dir, ["unpack"], "new passphrase");
    assert.equal(r.status, 3, r.stdout + r.stderr);
    assert.match(r.stdout, /::error::The cached desk\/data could not be opened/);
    assert.doesNotMatch(r.stdout, /EMPTY/);
    assert.equal(existsSync(join(dir, "desk/data")), false, "nothing is extracted");
    assert.ok(existsSync(join(dir, "desk/vault/ledger.tar.gz.enc")), "the saved copy stays where it is");
    // the old passphrase still opens it afterwards
    assert.equal(run(dir, ["unpack"], "old passphrase").status, 0);
    assert.equal(readFileSync(join(dir, "desk/data/ledger.json"), "utf8"), '{"fills":["made up"]}');
  });
});

test("a ledger that fails to open never replaces a ledger already in place, and leaves no temporary folder", () => {
  withLedger((dir) => {
    assert.equal(run(dir, ["pack"], "one").status, 0);
    writeFileSync(join(dir, "desk/data/ledger.json"), '{"fills":["in place"]}');
    const r = run(dir, ["unpack"], "other");
    assert.equal(r.status, 3);
    assert.equal(readFileSync(join(dir, "desk/data/ledger.json"), "utf8"), '{"fills":["in place"]}');
    assert.deepEqual(
      readdirSync(join(dir, "desk")).filter((n) => n.startsWith(".vault-open.")),
      [],
    );
  });
});

test("a damaged saved ledger stops with exit 3", () => {
  withLedger((dir) => {
    assert.equal(run(dir, ["pack"], "one").status, 0);
    const enc = join(dir, "desk/vault/ledger.tar.gz.enc");
    writeFileSync(enc, readFileSync(enc).subarray(0, 40));
    rmSync(join(dir, "desk/data"), { recursive: true });
    assert.equal(run(dir, ["unpack"], "one").status, 3);
    assert.equal(existsSync(join(dir, "desk/data")), false);
  });
});

test("a restored cache folder with no ledger in it stops with exit 3, not an empty start", () => {
  withLedger((dir) => {
    mkdirSync(join(dir, "desk/vault"), { recursive: true });
    rmSync(join(dir, "desk/data"), { recursive: true });
    const r = run(dir, ["unpack"], "one");
    assert.equal(r.status, 3);
    assert.match(r.stdout, /holds no ledger/);
  });
});

test("restore opens an encrypted backup artifact copy, and refuses one it cannot open", () => {
  withLedger((dir) => {
    assert.equal(run(dir, ["pack"], "one").status, 0);
    const backup = join(dir, "ledger.tar.gz.enc");
    writeFileSync(backup, readFileSync(join(dir, "desk/vault/ledger.tar.gz.enc")));
    rmSync(join(dir, "desk/data"), { recursive: true });
    const ok = run(dir, ["restore", backup], "one");
    assert.equal(ok.status, 0, ok.stdout + ok.stderr);
    assert.equal(readFileSync(join(dir, "desk/data/ledger.json"), "utf8"), '{"fills":["made up"]}');
    rmSync(join(dir, "desk/data"), { recursive: true });
    assert.equal(run(dir, ["restore", backup], "two").status, 3);
    assert.equal(existsSync(join(dir, "desk/data")), false);
    assert.equal(run(dir, ["restore", backup], undefined).status, 1);
    assert.equal(run(dir, ["restore", join(dir, "missing.enc")], "one").status, 3);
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
