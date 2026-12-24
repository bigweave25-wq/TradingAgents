import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { loadConfig } from "../src/core/config.ts";
import { Ledger } from "../src/core/db.ts";
import { AUTO_TAKE_LINE, autoTakeOn, takenOnPaper } from "../src/notify/autoTake.ts";

const ON = { autoTake: { enabled: true } };
const OFF = { autoTake: { enabled: false } };

test("with auto-take off, only a Paper trade it tap counts as taken", () => {
  const ledger = new Ledger(":memory:");
  ledger.addUserAction("alert:a", "paper_trade");
  ledger.addUserAction("alert:b", "pass");
  assert.equal(takenOnPaper(ledger, "alert:a", OFF), true);
  assert.equal(takenOnPaper(ledger, "alert:b", OFF), false);
  assert.equal(takenOnPaper(ledger, "alert:c", OFF), false, "no tap");
  assert.equal(takenOnPaper(ledger, "alert:c", {}), false, "no autoTake key at all");
});

test("with auto-take on, an alert with no tap counts as taken and Pass still leaves it out", () => {
  const ledger = new Ledger(":memory:");
  ledger.addUserAction("alert:a", "paper_trade");
  ledger.addUserAction("alert:b", "pass");
  assert.equal(takenOnPaper(ledger, "alert:a", ON), true);
  assert.equal(takenOnPaper(ledger, "alert:b", ON), false);
  assert.equal(takenOnPaper(ledger, "alert:c", ON), true);
  assert.match(AUTO_TAKE_LINE, /unless you tap Pass/);
  assert.match(AUTO_TAKE_LINE, /No order is placed/);
});

test("the shipped desk has auto-take switched off until the freeze ends", () => {
  assert.equal(autoTakeOn(loadConfig()), false);
});

test("loadConfig refuses an autoTake switch that isn't true or false", () => {
  const raw = JSON.parse(readFileSync(new URL("../config/desk.json", import.meta.url), "utf8"));
  const dir = mkdtempSync(join(tmpdir(), "autotake-config-"));
  try {
    const path = join(dir, "desk.json");
    writeFileSync(path, JSON.stringify({ ...raw, autoTake: { enabled: "yes" } }));
    assert.throws(() => loadConfig(path), /"autoTake\.enabled" must be true or false/);
    writeFileSync(path, JSON.stringify({ ...raw, autoTake: { enabled: true } }));
    assert.equal(autoTakeOn(loadConfig(path)), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
