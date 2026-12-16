import assert from "node:assert/strict";
import { test } from "node:test";
import { Ledger } from "../src/core/db.ts";
import type { DeskConfig } from "../src/core/types.ts";
import { markUpgrade } from "../src/flow/cadence.ts";
import {
  BOARD_STATE,
  lastScoreboard,
  runScoreboard,
  safeScoreboard,
  scoreboardChanges,
  tiersInForce,
} from "../src/lab/scoreboardRound.ts";
import { CONFIG, recipe } from "./helpers.ts";
import { idea, spread } from "./scoreboardKit.ts";

const ON: DeskConfig = { ...CONFIG, scoreboard: { enabled: true, shadow: true } };
const STEADY = [1, 0.8, 1.2, -0.2];
const run = (ledger: Ledger, today: string, recipes = [recipe("long")]) =>
  runScoreboard({ ledger, recipes, config: ON, today });

test("the weekly round writes the table, the tier in force and the summary, and names the strategy", () => {
  const ledger = new Ledger(":memory:");
  const r = recipe("long");
  spread(ledger, 40, STEADY, { recipeId: r.id, mood: "up-calm" });
  spread(ledger, 6, [1, -1], { recipeId: "other@1" });
  const s = run(ledger, "2027-07-03", [r]);
  assert.equal(s.mode, "shadow");
  const long = s.states.find((x) => x.strategy === r.id);
  assert.equal(long?.name, "long", "the recipe's name, not its hash");
  assert.equal(long?.n, 40);
  assert.equal(long?.tooFew, false);
  assert.equal(long?.tierInForce, long?.tier);
  assert.equal(long?.tierSince, "2027-07-03");
  assert.deepEqual(long?.classes, ["stocks"]);
  const small = s.states.find((x) => x.strategy === "other@1");
  assert.equal(small?.tooFew, true);
  assert.equal(small?.tierInForce, null, "too few trades: no tier");
  assert.equal(small?.size.multiplier, 1);
  assert.match(small?.size.reason ?? "", /unscored|base/);
  const rows = ledger.scoreboardLatest();
  assert.ok(rows.some((x) => x.strategy === r.id && x.assetClass === "all" && x.mood === "all"));
  assert.ok(rows.some((x) => x.strategy === r.id && x.assetClass === "stocks" && x.mood === "up-calm"));
  const roll = rows.find((x) => x.strategy === r.id && x.assetClass === "all");
  assert.equal(roll?.wouldSize, 1);
  assert.ok(roll?.tierInForce);
  assert.equal(rows.find((x) => x.strategy === "other@1")?.tier, "too few");
  assert.equal(rows.find((x) => x.strategy === r.id && x.mood === "up-calm")?.wouldSize, null);
  assert.deepEqual(lastScoreboard(ledger)?.asOf, "2027-07-03");
  assert.equal(tiersInForce(ledger)[r.id]?.since, "2027-07-03");
  // Rerunning the same day replaces the day's rows.
  const again = run(ledger, "2027-07-03", [r]);
  assert.equal(ledger.scoreboardLatest().length, rows.length);
  assert.equal(again.changes.length, 0, "a strategy already scored is not a change");
});

test("a steady winner can reach champion-candidate in its cell, and still gets no size above base without 60 forward trades", () => {
  const ledger = new Ledger(":memory:");
  const r = recipe("long");
  spread(ledger, 40, STEADY, { recipeId: r.id });
  const s = run(ledger, "2027-07-03", [r]);
  const st = s.states[0];
  assert.equal(st?.tier, "champion-candidate");
  assert.equal(st?.size.multiplier, 1);
  assert.match(st?.size.reason ?? "", /champion-candidate/);
});

test("a tier changes at most once per 28 days: 27 days later it only waits, 28 it moves", () => {
  const ledger = new Ledger(":memory:");
  const r = recipe("long");
  spread(ledger, 40, STEADY, { recipeId: r.id });
  const first = run(ledger, "2027-07-03", [r]);
  assert.equal(first.states[0]?.tierInForce, "champion-candidate");
  // The record turns: 80 losing trades.
  spread(ledger, 80, [-1, -0.8, -1.2], { recipeId: r.id, monthOffset: 6 });
  const wait = run(ledger, "2027-07-30", [r]);
  assert.equal(wait.states[0]?.tier, "reject", "the evidence already says reject");
  assert.equal(wait.states[0]?.tierInForce, "champion-candidate", "27 days: the tier in force stands");
  assert.deepEqual(wait.states[0]?.pending, { tier: "reject", on: "2027-07-31" });
  assert.equal(wait.changes.length, 0);
  const moved = run(ledger, "2027-07-31", [r]);
  assert.equal(moved.states[0]?.tierInForce, "reject");
  assert.equal(moved.states[0]?.pending, null);
  assert.deepEqual(
    moved.changes.map((c) => [c.from, c.to]),
    [["champion-candidate", "reject"]],
  );
  assert.equal(scoreboardChanges(ledger).length, 2, "the first scoring and the move are both kept");
});

test("a tier moves up one rank a month, never two at once", () => {
  const ledger = new Ledger(":memory:");
  const r = recipe("long");
  spread(ledger, 40, STEADY, { recipeId: r.id });
  // The strategy was a reject a month ago.
  ledger.setState(BOARD_STATE.tiers, JSON.stringify({ [r.id]: { tier: "reject", since: "2027-06-01" } }));
  markUpgrade(ledger, `scoreboard:${r.id}`, "2027-06-01");
  const s = run(ledger, "2027-07-03", [r]);
  assert.equal(s.states[0]?.tier, "champion-candidate");
  assert.equal(s.states[0]?.tierInForce, "unproven", "one rank up from reject");
  assert.equal(s.states[0]?.pending?.tier, "champion-candidate");
  assert.equal(s.states[0]?.pending?.on, "2027-07-31");
});

test("a clear loser is trimmed to half where it is found and off at the next monthly review", () => {
  const ledger = new Ledger(":memory:");
  const r = recipe("long");
  spread(ledger, 40, [-1, -0.8, -1.2], { recipeId: r.id });
  const first = run(ledger, "2027-07-03", [r]);
  assert.equal(first.states[0]?.tierInForce, "reject");
  assert.equal(first.states[0]?.size.multiplier, 0.5);
  assert.equal(ledger.scoreboardLatest().find((x) => x.assetClass === "all")?.wouldSize, 0.5);
  const later = run(ledger, "2027-07-31", [r]);
  assert.equal(later.states[0]?.size.multiplier, 0);
  // The paper account's drawdown halt puts every size back at base.
  ledger.setState("halted", "on");
  assert.equal(run(ledger, "2027-08-07", [r]).states[0]?.size.multiplier, 1);
});

test("the league's own hold-out replay is read from its table and shown beside the forward record", () => {
  const ledger = new Ledger(":memory:");
  const r = recipe("long");
  spread(ledger, 40, STEADY, { recipeId: r.id });
  ledger.setState(
    "league:table",
    JSON.stringify({
      at: "x",
      from: "a",
      to: "b",
      holdoutFrom: "c",
      variantsEver: 0,
      rows: [{ recipeId: r.id, holdout: { trades: 44, avgR: 0.21, dsr: 0.93 } }],
    }),
  );
  const s = run(ledger, "2027-07-03", [r]);
  assert.deepEqual(s.states[0]?.replay, { trades: 44, avgR: 0.21, dsr: 0.93 });
});

test("it fails neutral: off writes nothing, and a thrown error is caught and reported", () => {
  const ledger = new Ledger(":memory:");
  spread(ledger, 40, STEADY, { recipeId: "x@1" });
  const off = safeScoreboard({ ledger, recipes: [], config: CONFIG, today: "2027-07-03" });
  assert.deepEqual(off, { summary: null, error: null });
  assert.deepEqual(ledger.scoreboardLatest(), []);
  assert.equal(ledger.getState(BOARD_STATE.latest), null);
  const bad = safeScoreboard({
    ledger,
    recipes: null as unknown as never[],
    config: ON,
    today: "2027-07-03",
  });
  assert.equal(bad.summary, null);
  assert.ok(bad.error);
  const ok = safeScoreboard({ ledger, recipes: [], config: ON, today: "2027-07-03" });
  assert.equal(ok.error, null);
  assert.equal(ok.summary?.states.length, 1);
});

/** Every row of the tables the scoreboard must never touch, plus the state outside its own keys. */
function snapshot(ledger: Ledger): string {
  const tables = [
    "proposals",
    "verdicts",
    "alerts",
    "outcomes",
    "tickets",
    "trials",
    "runs",
    "moods",
    "scores",
  ];
  const dump = tables.map((t) => [t, ledger.db.prepare(`SELECT * FROM ${t} ORDER BY rowid`).all()]);
  const state = ledger.db
    .prepare(
      "SELECT key, value, updated_at FROM state WHERE key NOT LIKE 'scoreboard:%' AND key NOT LIKE 'upgrade:scoreboard:%' ORDER BY key",
    )
    .all();
  return JSON.stringify([dump, state]);
}

test("shadow mode: the round changes no idea, alert, ticket, outcome or other setting", () => {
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
    text: "x",
    createdAt: "2027-05-05T00:00:00Z",
  });
  ledger.db
    .prepare(
      "INSERT INTO tickets (id, alert_id, proposal_id, symbol, after, body, adapter, status, created_at) VALUES ('t', ?, ?, 'S', '2027-05-05', '{}', 'paper', 'working', 'x')",
    )
    .run(`alert:${id}`, id);
  ledger.setState("halted", "off");
  const before = snapshot(ledger);
  const s = run(ledger, "2027-07-03", [r]);
  assert.equal(s.states[0]?.size.multiplier, 0.5, "the rule would trim, and only says so");
  assert.equal(snapshot(ledger), before, "nothing outside the scoreboard's own keys moved");
  run(ledger, "2027-07-31", [r]);
  assert.equal(snapshot(ledger), before);
});
