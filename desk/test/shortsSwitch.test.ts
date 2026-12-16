import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Ledger } from "../src/core/db.ts";
import type { DeskConfig, Proposal } from "../src/core/types.ts";
import { libraryRecipe, type STRATEGIES, strategy } from "../src/engine/library.ts";
import { runSetup } from "../src/engine/setups.ts";
import { checkOne } from "../src/flow/stockChecks.ts";
import { replay } from "../src/lab/backtest.ts";
import { councilScan, type Member } from "../src/lab/council.ts";
import { checkText } from "../src/report/stockCheck.ts";
import { flips } from "../src/risk/flip.ts";
import { rule, withoutShortsSwitch } from "../src/risk/riskDesk.ts";
import { CONFIG, recipe, series } from "./helpers.ts";

// desk.json shorts.enabled false keeps shorts off the phone and out of tickets. Research and shadow
// grading must not notice it: they grade shorts exactly as with shorts on.

const OFF: DeskConfig = { ...CONFIG, shorts: { enabled: false, minAccount: 5000 } };
const ON: DeskConfig = { ...CONFIG, shorts: { enabled: true } };
const SHORT = recipe("short", { side: "short" });
const FALLING = new Map([
  ["A", series(140, (i) => 150 - i * 0.5)],
  ["B", series(140, (i) => 160 - i * 0.5)],
]);

test("a short recipe replays the same trades with shorts switched on or off", () => {
  const on = replay(SHORT, FALLING, ON, "2024-04-01");
  const off = replay(SHORT, FALLING, OFF, "2024-04-01");
  assert.ok(on.length > 0, "the short recipe trades on a falling market");
  assert.deepEqual(off, on);
  assert.deepEqual(replay(SHORT, FALLING, CONFIG, "2024-04-01"), on, "no shorts block at all: the same");
});

test("the live Risk Desk still turns a short down while shorts are off", () => {
  const bars = FALLING.get("A") ?? [];
  const idea = runSetup("A", bars.slice(0, 100), SHORT);
  assert.ok(idea, "the short setup fires");
  const p: Proposal = { ...idea, id: "x:A:short", runId: "t" };
  const state = {
    equity: 10_000,
    peakEquity: 10_000,
    pnlToday: 0,
    pnlThisWeek: 0,
    lossesToday: 0,
    alertsToday: 0,
    openTrades: 0,
    symbolsToday: new Set<string>(),
    stoppedToday: new Set<string>(),
    killSwitch: false,
    halted: false,
  };
  const live = rule(p, state, OFF);
  assert.equal(live.approved, false);
  assert.ok(live.vetoes.some((v) => v.includes("shorts are off")));
  assert.equal(rule(p, state, withoutShortsSwitch(OFF)).approved, rule(p, state, ON).approved);
  // "Would flip it" names the switch, so the list never suggests one other change would do.
  assert.ok(flips(p, state, OFF).some((f) => f.includes("shorts switched back on")));
  assert.ok(!flips(p, state, ON).some((f) => f.includes("shorts switched back on")));
  assert.ok(!flips({ ...p, side: "long" }, state, OFF).some((f) => f.includes("shorts switched back on")));
});

// --- The council's shadow record ---

const FALL = series(260, (i) => 60 - i * 0.1, "2023-01-02");

function shortMember(name: string, setup: string): Member {
  const r = libraryRecipe(strategy(setup) as (typeof STRATEGIES)[number], "short", {}, `-${name}`);
  return { recipe: r, market: "large", regimes: ["bear"], labTrades: 40, labAvgR: 0.2, joined: "2024-01-01" };
}

function councilLedger(): Ledger {
  const ledger = new Ledger(":memory:");
  const members = [shortMember("a", "momentum-6m"), shortMember("b", "ma-pullback")];
  ledger.setState(
    "council:state",
    JSON.stringify({ formed: "2024-01-01", members, reserves: [], changes: [] }),
  );
  return ledger;
}

test("council short picks are graded in shadow whether shorts are on or off", () => {
  const bars = new Map([
    ["SPY", FALL],
    ["DWN", FALL],
  ]);
  const session = FALL.at(-1)?.date ?? "";
  const run = (config: DeskConfig) => {
    const ledger = councilLedger();
    const scan = councilScan({ ledger, config, bars, runId: "r", session });
    const picks = ledger.proposals().filter((p) => p.recipeId.startsWith("council-h"));
    return { logged: scan?.logged ?? 0, picks: picks.map((p) => `${p.symbol} ${p.side} ${p.status}`) };
  };
  const on = run(ON);
  const off = run(OFF);
  assert.ok(on.logged > 0, "the short members agree on a short pick");
  assert.ok(on.picks.every((x) => x.includes("short") && x.endsWith("shadow")));
  assert.deepEqual(off, on);
});

// --- /ask answers and watch-list pings ---

test("/ask and watch pings never show a short setup to act on while shorts are off", async () => {
  const bars = FALLING.get("A") ?? [];
  const opts = (config: DeskConfig) => ({
    ledger: new Ledger(":memory:"),
    config,
    recipes: [SHORT],
    bars: async () => bars.slice(0, 100),
    send: null,
    now: new Date("2024-07-15T12:00:00Z"),
    catalystsPath: mkdtempSync(join(tmpdir(), "shorts-")),
  });
  const on = await checkOne(opts(ON), "A");
  assert.ok(typeof on !== "string");
  assert.equal(on.setup?.side, "short");
  assert.match(checkText(on), /SETUP NOW .*sell short/);

  const off = await checkOne(opts(OFF), "A");
  assert.ok(typeof off !== "string");
  assert.equal(off.setup, null);
  const text = checkText(off);
  assert.doesNotMatch(text, /SETUP NOW|sell short/);
  assert.match(text, /shorts are off until the real account holds \$5,000/);
});
