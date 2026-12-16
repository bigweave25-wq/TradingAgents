import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { loadConfig } from "../src/core/config.ts";
import { scoreboardOn } from "../src/lab/scoreboardRound.ts";

const raw = JSON.parse(readFileSync(new URL("../config/desk.json", import.meta.url), "utf8"));

function load(scoreboard: unknown): ReturnType<typeof loadConfig> {
  const dir = mkdtempSync(join(tmpdir(), "board-config-"));
  try {
    const path = join(dir, "desk.json");
    const { scoreboard: _drop, ...rest } = raw;
    writeFileSync(path, JSON.stringify(scoreboard === undefined ? rest : { ...rest, scoreboard }));
    return loadConfig(path);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("the shipped desk runs the scoreboard in shadow", () => {
  assert.deepEqual(raw.scoreboard, { enabled: true, shadow: true });
  const desk = loadConfig();
  assert.equal(scoreboardOn(desk), true);
  assert.equal(desk.scoreboard?.shadow, true);
});

test("scoreboard config: shadow on and off are accepted, absent means off", () => {
  assert.equal(scoreboardOn(load({ enabled: true, shadow: true })), true);
  assert.equal(scoreboardOn(load({ enabled: false, shadow: true })), false);
  assert.equal(scoreboardOn(load(undefined)), false);
});

test("a scoreboard that is not in shadow is refused: that mode is not built", () => {
  assert.throws(() => load({ enabled: true, shadow: false }), /"scoreboard.shadow" must be true/);
  assert.throws(() => load({ enabled: true }), /"scoreboard.shadow" must be true/);
  assert.throws(() => load({ enabled: true, mode: "active" }), /"scoreboard.shadow" must be true/);
  assert.throws(() => load({ enabled: "yes", shadow: true }), /"scoreboard.enabled" must be true or false/);
});
