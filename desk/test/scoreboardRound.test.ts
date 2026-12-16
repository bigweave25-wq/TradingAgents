import assert from "node:assert/strict";
import { test } from "node:test";
import { Ledger } from "../src/core/db.ts";
import type { DeskConfig } from "../src/core/types.ts";
import {
  BOARD_STATE,
  lastScoreboard,
  paceKey,
  runScoreboard,
  safeScoreboard,
  scoreboardChanges,
  tiersInForce,
} from "../src/lab/scoreboardRound.ts";
import { CONFIG, recipe } from "./helpers.ts";
import { idea, spread } from "./scoreboardKit.ts";

const ON: DeskConfig = { ...CONFIG, scoreboard: { enabled: true, shadow: true } };
const STEADY = [1, 0.8, 1.2, -0.2];
/** A record so even month to month that it clears the multiple-testing correction at 120 trades. */
const CHAMP = [1, 0.8, 1.2, 1, 0.8, 1.2, 0.5, 0.7, 0.3, 0.5, 0.7, 0.35];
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
  assert.equal(long?.tierInForce, "unproven", "a first scoring is held at unproven");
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
  assert.equal(roll?.tierInForce, "unproven");
  assert.equal(rows.find((x) => x.strategy === "other@1")?.tier, "too few");
  assert.equal(rows.find((x) => x.strategy === r.id && x.mood === "up-calm")?.wouldSize, null);
  assert.deepEqual(lastScoreboard(ledger)?.asOf, "2027-07-03");
  assert.equal(tiersInForce(ledger)[r.id]?.since, "2027-07-03");
  assert.equal(
    ledger.getState(paceKey(r.id)),
    "2027-07-03",
    "the pacing key sits under the scoreboard prefix",
  );
  assert.equal(ledger.getState(`upgrade:scoreboard:${r.id}`), null);
});

test("a rerun on the same day gives the same tiers, the same changes and the same rows", () => {
  const ledger = new Ledger(":memory:");
  const r = recipe("long");
  spread(ledger, 120, CHAMP, { recipeId: r.id });
  const first = run(ledger, "2027-07-03", [r]);
  assert.deepEqual(
    first.changes.map((c) => [c.from, c.to]),
    [[null, "unproven"]],
  );
  const rows = ledger.scoreboardLatest();
  const log = scoreboardChanges(ledger);
  const again = run(ledger, "2027-07-03", [r]);
  assert.deepEqual(again.changes, first.changes, "the rerun reports what the first run changed");
  assert.deepEqual(again.states, first.states);
  assert.deepEqual(
    ledger.scoreboardLatest(),
    rows.map((x) => ({ ...x })),
  );
  assert.equal(scoreboardChanges(ledger).length, log.length, "the change log is not doubled");
  assert.equal(tiersInForce(ledger)[r.id]?.since, "2027-07-03");
  assert.deepEqual(again.states[0]?.pending, first.states[0]?.pending);
  // A move on the day is carried over too: week 5 moves it up, and the rerun says so again.
  const moved = run(ledger, "2027-07-31", [r]);
  assert.equal(moved.changes.length, 1);
  assert.deepEqual(run(ledger, "2027-07-31", [r]).changes, moved.changes);
  assert.equal(scoreboardChanges(ledger).length, 2);
});

test("every weekly look counts as a try: the days the table was saved are counted, a rerun is not a new look", () => {
  const ledger = new Ledger(":memory:");
  const r = recipe("long");
  spread(ledger, 120, CHAMP, { recipeId: r.id });
  assert.equal(ledger.scoreboardLooksBefore("2027-07-31"), 0);
  for (const day of ["2027-07-03", "2027-07-10", "2027-07-10", "2027-07-17"]) run(ledger, day, [r]);
  assert.equal(ledger.scoreboardLooksBefore("2027-07-17"), 2);
  assert.equal(ledger.scoreboardLooksBefore("2027-07-24"), 3, "three distinct days, however many runs");
});

test("nothing the scoreboard stores or says calls the recent half a lock box", () => {
  const ledger = new Ledger(":memory:");
  const r = recipe("long");
  spread(ledger, 40, STEADY, { recipeId: r.id, mood: "up-calm" });
  const s = run(ledger, "2027-07-03", [r]);
  const stored = JSON.stringify([ledger.scoreboardLatest(), lastScoreboard(ledger), s]);
  assert.doesNotMatch(stored, /lock/i);
  const parts = ledger.scoreboardLatest().find((x) => x.assetClass === "all")?.parts ?? {};
  assert.ok("recent" in parts && !("lock" in parts));
});

test("a first scoring is held at unproven, never straight to champion-candidate, and rises one rank per 28 days", () => {
  const ledger = new Ledger(":memory:");
  const r = recipe("long");
  spread(ledger, 120, CHAMP, { recipeId: r.id });
  const first = run(ledger, "2027-07-03", [r]);
  const st = first.states[0];
  assert.equal(st?.tier, "champion-candidate", "the evidence says champion-candidate");
  assert.equal(st?.tierInForce, "unproven", "but a new strategy starts at unproven");
  assert.deepEqual(st?.pending, { tier: "promising", on: "2027-07-31" });
  assert.equal(st?.size.multiplier, 1, "no size above base from a first scoring");
  assert.equal(first.nextStepDate, "2027-07-31");
  const wait = run(ledger, "2027-07-30", [r]);
  assert.equal(wait.states[0]?.tierInForce, "unproven", "27 days: nothing moves");
  const second = run(ledger, "2027-07-31", [r]);
  assert.equal(second.states[0]?.tierInForce, "promising", "28 days: one rank up");
  assert.deepEqual(second.states[0]?.pending, { tier: "champion-candidate", on: "2027-08-28" });
  assert.equal(run(ledger, "2027-08-27", [r]).states[0]?.tierInForce, "promising");
  const third = run(ledger, "2027-08-28", [r]);
  assert.equal(third.states[0]?.tierInForce, "champion-candidate");
  assert.equal(third.states[0]?.pending, null);
  assert.deepEqual(
    scoreboardChanges(ledger).map((c) => [c.from, c.to]),
    [
      [null, "unproven"],
      ["unproven", "promising"],
      ["promising", "champion-candidate"],
    ],
  );
});

test("a first scoring is never straight to reject; a fall then takes effect at the next weekly review", () => {
  const ledger = new Ledger(":memory:");
  const r = recipe("long");
  spread(ledger, 40, [-1, -0.8, -1.2], { recipeId: r.id });
  const first = run(ledger, "2027-07-03", [r]);
  assert.equal(first.states[0]?.tier, "reject");
  assert.equal(first.states[0]?.tierInForce, "unproven", "held at unproven the first time");
  assert.equal(first.states[0]?.size.multiplier, 1);
  const next = run(ledger, "2027-07-10", [r]);
  assert.equal(next.states[0]?.tierInForce, "reject", "a fall does not wait 28 days");
  assert.deepEqual(
    next.changes.map((c) => [c.from, c.to]),
    [["unproven", "reject"]],
  );
});

test("a fall is never delayed: champion-candidate to reject at the next review, and the wait for a rise restarts", () => {
  const ledger = new Ledger(":memory:");
  const r = recipe("long");
  spread(ledger, 120, CHAMP, { recipeId: r.id });
  ledger.setState(
    BOARD_STATE.tiers,
    JSON.stringify({ [r.id]: { tier: "champion-candidate", since: "2027-05-01" } }),
  );
  ledger.setState(paceKey(r.id), "2027-05-01");
  // The record turns: 120 losing trades.
  spread(ledger, 120, [-1, -0.8, -1.2], { recipeId: r.id, monthOffset: 6 });
  const fell = run(ledger, "2027-07-10", [r]);
  assert.equal(fell.states[0]?.tier, "reject");
  assert.equal(fell.states[0]?.tierInForce, "reject", "9 days after the last change, and still it falls");
  assert.deepEqual(
    fell.changes.map((c) => [c.from, c.to]),
    [["champion-candidate", "reject"]],
  );
  assert.equal(ledger.getState(paceKey(r.id)), "2027-07-10", "and a rise now waits 28 days from the fall");
});

test("a tier moves up one rank a month, never two at once", () => {
  const ledger = new Ledger(":memory:");
  const r = recipe("long");
  spread(ledger, 120, CHAMP, { recipeId: r.id });
  // The strategy was a reject a month ago.
  ledger.setState(BOARD_STATE.tiers, JSON.stringify({ [r.id]: { tier: "reject", since: "2027-06-01" } }));
  ledger.setState(paceKey(r.id), "2027-06-01");
  const s = run(ledger, "2027-07-03", [r]);
  assert.equal(s.states[0]?.tier, "champion-candidate");
  assert.equal(s.states[0]?.tierInForce, "unproven", "one rank up from reject");
  assert.equal(s.states[0]?.pending?.tier, "promising");
  assert.equal(s.states[0]?.pending?.on, "2027-07-31");
});

test("the pacing key moves under the scoreboard prefix, and an old key is carried over once", () => {
  const ledger = new Ledger(":memory:");
  const r = recipe("long");
  spread(ledger, 120, CHAMP, { recipeId: r.id });
  ledger.setState(BOARD_STATE.tiers, JSON.stringify({ [r.id]: { tier: "reject", since: "2027-06-20" } }));
  // The key the first version wrote: upgrade:scoreboard:<strategy>.
  ledger.setState(`upgrade:scoreboard:${r.id}`, "2027-06-20");
  const s = run(ledger, "2027-07-03", [r]);
  assert.equal(s.states[0]?.tierInForce, "reject", "13 days after the old key's date: not due");
  assert.equal(s.states[0]?.pending?.on, "2027-07-18");
  assert.equal(ledger.getState(paceKey(r.id)), "2027-06-20", "carried over");
  assert.equal(ledger.getState(`upgrade:scoreboard:${r.id}`), null, "and the old key is gone");
  assert.deepEqual(ledger.stateKeys("upgrade:"), []);
  assert.equal(run(ledger, "2027-07-18", [r]).states[0]?.tierInForce, "unproven");
});

test("nothing is paced or saved if the save fails: the pacing dates go in with the tiers or not at all", () => {
  const ledger = new Ledger(":memory:");
  const r = recipe("long");
  spread(ledger, 120, CHAMP, { recipeId: r.id });
  const save = ledger.saveScoreboard.bind(ledger);
  ledger.saveScoreboard = () => {
    throw new Error("disk full");
  };
  assert.throws(() => run(ledger, "2027-07-03", [r]), /disk full/);
  assert.deepEqual(ledger.stateKeys("scoreboard:"), []);
  assert.deepEqual(ledger.stateKeys("upgrade:"), []);
  // The real save is one transaction: a bad row rolls back the state keys written with it.
  const bad = { asOf: "2027-07-03", strategy: "x", n: null } as unknown as Parameters<typeof save>[1][number];
  assert.throws(() => save("2027-07-03", [bad], { "scoreboard:tiers": "{}" }, []));
  assert.equal(ledger.getState("scoreboard:tiers"), null);
  ledger.saveScoreboard = save;
  assert.equal(run(ledger, "2027-07-03", [r]).states[0]?.tierInForce, "unproven");
  assert.equal(ledger.getState(paceKey(r.id)), "2027-07-03");
});

test("a clear loser is half size on the day the rule is met and off 28 days after that day", () => {
  const ledger = new Ledger(":memory:");
  const r = recipe("long");
  spread(ledger, 40, [-1, -0.8, -1.2], { recipeId: r.id });
  const first = run(ledger, "2027-07-03", [r]);
  assert.equal(first.states[0]?.size.multiplier, 1, "held at unproven the first time");
  const found = run(ledger, "2027-07-10", [r]);
  assert.equal(found.states[0]?.tierInForce, "reject");
  assert.equal(found.states[0]?.size.multiplier, 0.5);
  assert.equal(ledger.scoreboardLatest().find((x) => x.assetClass === "all")?.wouldSize, 0.5);
  assert.deepEqual(JSON.parse(ledger.getState(BOARD_STATE.losers) ?? "{}"), { [r.id]: "2027-07-10" });
  assert.equal(run(ledger, "2027-08-06", [r]).states[0]?.size.multiplier, 0.5, "27 days after the first day");
  const off = run(ledger, "2027-08-07", [r]);
  assert.equal(off.states[0]?.size.multiplier, 0);
  // The paper account's drawdown halt puts every size back at base.
  ledger.setState("halted", "on");
  assert.equal(run(ledger, "2027-08-14", [r]).states[0]?.size.multiplier, 1);
});

test("a late reject: a strategy rejected long ago is half size, not off, on the day its loser rule is first met", () => {
  const ledger = new Ledger(":memory:");
  const r = recipe("long");
  // Slightly under zero and noisy by month: a reject on the score, but not clearly below zero.
  spread(ledger, 40, [-0.6, 0.8, -0.5, 0.3, -0.7, 0.5], { recipeId: r.id });
  run(ledger, "2027-07-03", [r]);
  const rejected = run(ledger, "2027-07-10", [r]);
  assert.equal(rejected.states[0]?.tierInForce, "reject");
  assert.equal(rejected.states[0]?.size.multiplier, 1, "the loser rule is not met: base size");
  assert.match(rejected.states[0]?.size.reason ?? "", /loser rule is not met/);
  // Five weeks later it has lost clearly. The tier has been reject for 35 days.
  spread(ledger, 60, [-1, -0.9, -1.1], { recipeId: r.id });
  const late = run(ledger, "2027-08-14", [r]);
  assert.equal(late.states[0]?.tierInForce, "reject");
  assert.equal(late.states[0]?.tierSince, "2027-07-10");
  assert.equal(late.states[0]?.size.multiplier, 0.5, "half size first, even though the tier is 35 days old");
  assert.equal(run(ledger, "2027-09-10", [r]).states[0]?.size.multiplier, 0.5);
  assert.equal(run(ledger, "2027-09-11", [r]).states[0]?.size.multiplier, 0);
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

/** Every table except the scoreboard's own, row by row, and every state key outside `scoreboard:`. */
function snapshot(ledger: Ledger): string {
  const tables = ledger.db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .all()
    .map((r) => String(r.name))
    .filter((name) => name !== "scoreboard" && name !== "state");
  const dump = tables.map((t) => [t, ledger.db.prepare(`SELECT * FROM ${t} ORDER BY rowid`).all()]);
  const state = ledger.db
    .prepare("SELECT key, value, updated_at FROM state WHERE key NOT LIKE 'scoreboard:%' ORDER BY key")
    .all();
  return JSON.stringify([dump, state]);
}

test("the snapshot covers every table in the ledger, so a new table cannot slip past the shadow guard", () => {
  const ledger = new Ledger(":memory:");
  const names = ledger.db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
    .all()
    .map((r) => String(r.name));
  const dumped = JSON.parse(snapshot(ledger))[0].map((t: [string]) => t[0]);
  assert.deepEqual([...dumped].sort(), names.filter((n) => n !== "scoreboard" && n !== "state").sort());
  for (const must of ["proposals", "alerts", "outcomes", "tickets", "trials", "moods", "scores"])
    assert.ok(dumped.includes(must), must);
});

test("shadow mode: the round changes no idea, alert, ticket, outcome or other setting, and writes only scoreboard: keys", () => {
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
  const keys = () =>
    ledger.db
      .prepare("SELECT key FROM state ORDER BY key")
      .all()
      .map((k) => String(k.key));
  const keysBefore = keys();
  const before = snapshot(ledger);
  run(ledger, "2027-07-03", [r]);
  const s = run(ledger, "2027-07-10", [r]);
  assert.equal(s.states[0]?.size.multiplier, 0.5, "the rule would trim, and only says so");
  assert.equal(snapshot(ledger), before, "nothing outside the scoreboard's own keys moved");
  run(ledger, "2027-07-31", [r]);
  assert.equal(snapshot(ledger), before);
  const added = keys().filter((k) => !keysBefore.includes(k));
  assert.ok(added.length > 0);
  for (const k of added) assert.match(k, /^scoreboard:/, `${k} is outside the scoreboard prefix`);
  assert.ok(added.includes(paceKey(r.id)));
  assert.ok(!keys().some((k) => k.startsWith("upgrade:scoreboard:")));
});
