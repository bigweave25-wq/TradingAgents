import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { Ledger } from "../src/core/db.ts";
import type { DeskConfig } from "../src/core/types.ts";
import { runScoreboard } from "../src/lab/scoreboardRound.ts";
import { appFeed } from "../src/report/app.ts";
import { scoreboardFeed } from "../src/report/scoreboard.ts";
import { CONFIG, recipe, series } from "./helpers.ts";
import { idea, spread } from "./scoreboardKit.ts";

const ROOT = new URL("../", import.meta.url).pathname;

function files(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === "__pycache__" || name.startsWith(".")) continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) files(path, out);
    else if (/\.(ts|js|mjs|py)$/.test(name)) out.push(path);
  }
  return out;
}

/** The ways a module can reach another: static and dynamic imports, requires, and python imports. */
const IMPORT_OF_SCOREBOARD =
  /(?:\bfrom\s+|\bimport\s*\(?\s*|\brequire\s*\(\s*)["'][^"']*scoreboard[^"']*["']|^\s*(?:from|import)\s+[\w.]*scoreboard|^\s*from\s+[\w.]+\s+import\s+.*scoreboard/im;
/** A state key of the scoreboard read by name, which would reach it with no import at all. */
const KEY_OF_SCOREBOARD = /["'`]scoreboard:/;

test("nothing that sizes, vetoes, alerts, tickets or trades can reach the scoreboard", () => {
  // Shadow mode, enforced: no module in these places imports a scoreboard module or reads its state keys.
  // (flow/cadence.ts is used BY the scoreboard for its pacing; the reverse never happens.)
  const dirs = [
    "src/risk",
    "src/exec",
    "src/notify",
    "src/flow",
    "src/engine",
    "src/agents",
    "src/data",
    "broker",
  ];
  let seen = 0;
  for (const dir of dirs) {
    for (const file of files(join(ROOT, dir))) {
      seen++;
      const text = readFileSync(file, "utf8");
      assert.doesNotMatch(text, IMPORT_OF_SCOREBOARD, `${file} imports a scoreboard module`);
      assert.doesNotMatch(text, KEY_OF_SCOREBOARD, `${file} reads a scoreboard state key`);
    }
  }
  assert.ok(seen > 40, `only ${seen} files were checked: the guard is not looking where it should`);
  for (const file of [join(ROOT, "src/gate.ts")])
    assert.doesNotMatch(readFileSync(file, "utf8"), IMPORT_OF_SCOREBOARD, file);
});

test("the guard itself catches an import, a dynamic import, a require, a python import and a key read", () => {
  for (const bad of [
    'import { x } from "../lab/scoreboardRound.ts";',
    'import * as b from "../report/scoreboard.ts"',
    'const m = await import("../lab/scoreboardSize.ts");',
    'const m = require("./scoreboard");',
    "from desk.lab import scoreboard",
    "import scoreboard",
  ])
    assert.match(bad, IMPORT_OF_SCOREBOARD, bad);
  assert.match('ledger.getState("scoreboard:tiers")', KEY_OF_SCOREBOARD);
  assert.doesNotMatch('import { markUpgrade } from "../flow/cadence.ts";', IMPORT_OF_SCOREBOARD);
});

test("the app feed built the way cli.ts builds it holds the scoreboard's aggregates and no ticker, level or chat id", () => {
  const SPY = series(40, (i) => 500 + i, "2024-07-01");
  const ON: DeskConfig = { ...CONFIG, scoreboard: { enabled: true, shadow: true } };
  const ledger = new Ledger(":memory:");
  const r = recipe("long");
  spread(ledger, 40, [-1, -0.8, -1.2], { recipeId: r.id, mood: "down-wild" });
  const id = idea(ledger, { recipeId: r.id, date: "2027-05-05", r: 1 });
  ledger.addAlert({
    id: `alert:${id}`,
    proposalId: id,
    shares: 10,
    riskDollars: 5,
    outBy: "13:45",
    text: "buy ZZTOP at 123.45, stop 120.01",
    createdAt: "2027-05-05T00:00:00Z",
  });
  ledger.setState("telegram:chat", "987654321");
  const input = (config: DeskConfig) => ({
    ideas: ledger.proposals(),
    graded: ledger.graded(),
    tickets: ledger.tickets(),
    config,
    spy: SPY,
    ivan: [],
    market: null,
    bars: new Map(),
    now: new Date("2027-07-10T12:00:00Z"),
    scoreboard: scoreboardFeed(ledger, config),
  });
  assert.equal(appFeed(input(ON)).scoreboard, null, "nothing saved yet: no card");
  runScoreboard({ ledger, recipes: [r], config: ON, today: "2027-07-03" });
  runScoreboard({ ledger, recipes: [r], config: ON, today: "2027-07-10" });
  assert.equal(appFeed(input(CONFIG)).scoreboard, null, "switched off: no card even with a saved run");
  const card = appFeed(input(ON)).scoreboard;
  assert.equal(card?.mode, "shadow");
  assert.equal(card?.tiers.reject, 1);
  assert.deepEqual(card?.losers, ["long"]);
  const json = JSON.stringify(card);
  for (const key of ["symbol", "ticker", "fill", "chat", "entry", "stop", "target", "level", "token"])
    assert.doesNotMatch(json, new RegExp(`"[^"]*${key}[^"]*":`, "i"), key);
  for (const secret of ["987654321", "ZZTOP", "123.45", "120.01", "alert:", ...CONFIG.watchlist])
    assert.ok(!json.includes(secret), secret);
  // The symbols the record was built from (S1, S2, ...) never reach the card either.
  assert.doesNotMatch(json, /"S\d+"/);
  assert.doesNotMatch(json, /sb\d+/, "no idea id");
  // And cli.ts hands the feed exactly this function's answer, not a card of its own.
  const cli = readFileSync(join(ROOT, "src/cli.ts"), "utf8");
  assert.match(cli, /scoreboard: scoreboardFeed\(ledger, config\)/);
  assert.doesNotMatch(cli, /appScoreboard\(/, "the feed is assembled by scoreboardFeed only");
});
