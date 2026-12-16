import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Ledger } from "../src/core/db.ts";
import type { OutcomeStatus } from "../src/core/types.ts";
import {
  appBuildHash,
  appFeed,
  appStatus,
  lessonOf,
  MIN_GRADED_FOR_STATS,
  writeAppSite,
} from "../src/report/app.ts";
import { CONFIG, series } from "./helpers.ts";

const SPY = series(40, (i) => 500 + i, "2024-07-01");
const d = (i: number) => SPY[i]?.date ?? "";

function idea(ledger: Ledger, i: number, symbol: string, score: number, outcome?: [OutcomeStatus, number]) {
  const id = `${d(i)}:${symbol}:r@x`;
  ledger.addProposal(
    {
      id,
      runId: "r",
      recipeId: "r@x",
      agent: "rico",
      symbol,
      side: "long",
      basedOn: d(i),
      entryLow: 10,
      entryHigh: 10.2,
      stop: 9.5,
      target1: 11.5,
      target2: 12,
      atr: 1,
      lastClose: 10,
      avgVolume: 1e7,
      score,
      why: "breakout on volume",
    },
    10,
    "alerted",
  );
  ledger.addAlert({
    id: `alert:${id}`,
    proposalId: id,
    shares: 10,
    riskDollars: 5,
    outBy: "13:45",
    text: "x",
    createdAt: "",
  });
  if (outcome)
    ledger.saveOutcome({
      proposalId: id,
      order: "worst",
      tradeDate: d(i + 1),
      status: outcome[0],
      fill: outcome[0] === "no_fill" ? null : 10,
      exit: 10,
      r: outcome[1],
      pnl: outcome[1] * 5,
    });
  return id;
}

const build = (ledger: Ledger) =>
  appFeed({
    ideas: ledger.proposals(),
    graded: ledger.graded(),
    tickets: ledger.tickets(),
    config: CONFIG,
    spy: SPY,
    ivan: ledger.verdictsBy("ivan"),
    market: "SPY uptrend: longs first",
    bars: new Map([["AAA", SPY]]),
    now: new Date("2024-08-10T12:00:00Z"),
  });

test("statuses read in plain words", () => {
  assert.equal(appStatus(null), "Waiting");
  const o = (status: OutcomeStatus) => ({
    proposalId: "",
    order: "worst" as const,
    tradeDate: "",
    status,
    fill: 1,
    exit: 1,
    r: 0,
    pnl: 0,
  });
  assert.equal(appStatus(o("target2")), "Target hit");
  assert.equal(appStatus(o("stop")), "Stopped out");
  assert.equal(appStatus(o("close")), "Closed at time stop");
  assert.equal(appStatus(o("no_fill")), "Never filled");
});

test("today shows the latest session's alerts, strongest first, with a 1-10 score and chart bars", () => {
  const ledger = new Ledger(":memory:");
  idea(ledger, 1, "OLD", 1, ["stop", -1]);
  idea(ledger, 20, "AAA", 3);
  idea(ledger, 20, "BBB", 9);
  const f = build(ledger);
  assert.deepEqual(
    f.today.map((i) => i.symbol),
    ["BBB", "AAA"],
  );
  assert.equal(f.today[0]?.score, 10);
  assert.ok((f.today[1]?.score ?? 0) >= 1 && (f.today[1]?.score ?? 0) < 10);
  assert.equal(f.today[1]?.status, "Waiting");
  assert.ok((f.today[1]?.bars.length ?? 0) > 0 && f.today[1]?.bars.every((b) => b[0] <= d(20)));
  assert.equal(f.recent[0]?.symbol, "OLD");
  assert.equal(f.recent[0]?.status, "Stopped out");
  assert.equal(f.cutoff.time, "13:15");
  assert.equal(f.market, "SPY uptrend: longs first");
});

test("stats and the lesson stay hidden until enough trades are graded", () => {
  const ledger = new Ledger(":memory:");
  for (let i = 0; i < MIN_GRADED_FOR_STATS - 1; i++) idea(ledger, i, `S${i}`, 1, ["target1", 1]);
  let f = build(ledger);
  assert.equal(f.score.showStats, false);
  assert.equal(f.score.winRate, null);
  assert.equal(f.lesson, null);
  idea(ledger, 30, "LAST", 1, ["stop", -1]);
  f = build(ledger);
  assert.equal(f.score.showStats, true);
  assert.equal(f.score.graded, MIN_GRADED_FOR_STATS);
  assert.equal(f.score.winRate, 0.9);
  assert.equal(f.agents[0]?.name, "rico");
  assert.equal(f.agents[0]?.trend.length, MIN_GRADED_FOR_STATS);
  assert.equal(f.strategies[0]?.years, 1);
  assert.match(lessonOf(ledger.graded()) ?? "", /reached a target/);
});

test("the app keeps taps and pass notes out, and ships with every file it needs", () => {
  const ledger = new Ledger(":memory:");
  const id = idea(ledger, 20, "AAA", 5);
  ledger.addUserAction(`alert:${id}`, "pass", null);
  ledger.notePass(`alert:${id}`, "dentist appointment");
  const site = mkdtempSync(join(tmpdir(), "app-"));
  writeAppSite(site, build(ledger));
  const files = readdirSync(join(site, "app")).sort();
  for (const name of [
    "app.css",
    "app.js",
    "app.json",
    "icon-192.png",
    "icon-512.png",
    "index.html",
    "manifest.webmanifest",
    "sw.js",
  ])
    assert.ok(files.includes(name), `missing ${name}`);
  const json = readFileSync(join(site, "app", "app.json"), "utf8");
  assert.doesNotMatch(json, /dentist|passed|paper traded|chat_?id/i);
  assert.ok(json.includes("AAA"));
});

test("each build stamps a hash of the app's files into the offline cache name, so phones update", () => {
  const site = mkdtempSync(join(tmpdir(), "app-"));
  writeAppSite(site, build(new Ledger(":memory:")));
  const sw = readFileSync(join(site, "app", "sw.js"), "utf8");
  assert.match(sw, new RegExp(`const CACHE = "desk-app-${appBuildHash()}"`));
  assert.doesNotMatch(sw, /desk-app-v1/);
  // A change to any app file changes the name.
  const copy = mkdtempSync(join(tmpdir(), "appsrc-"));
  const src = join(import.meta.dirname, "..", "app");
  for (const name of readdirSync(src)) writeFileSync(join(copy, name), readFileSync(join(src, name)));
  const before = appBuildHash(copy);
  writeFileSync(join(copy, "app.js"), `${readFileSync(join(copy, "app.js"), "utf8")}\n// new build\n`);
  assert.notEqual(appBuildHash(copy), before);
});

test("the app's own code reads only its own data and cannot trade", () => {
  const dir = join(import.meta.dirname, "..", "app");
  for (const name of readdirSync(dir)) {
    const text = readFileSync(join(dir, name), "utf8");
    assert.doesNotMatch(text, new RegExp(["web", "bull"].join(""), "i"), name);
    assert.doesNotMatch(text, /\/v2\/orders|alpaca|api\.telegram|XMLHttpRequest|WebSocket\(/i, name);
    const fetches = [...text.matchAll(/fetch\(([^)]*)\)/g)].map((m) => m[1]);
    for (const f of fetches) assert.ok(/^"app\.json"|^e\.request/.test(f ?? ""), `${name} fetches ${f}`);
  }
});

test("the app gets the Chief's next-run time and problems, so it can tell when the desk has stopped", () => {
  const ledger = new Ledger(":memory:");
  const feed = appFeed({
    ideas: [],
    graded: [],
    tickets: [],
    config: CONFIG,
    spy: SPY,
    ivan: [],
    market: null,
    bars: new Map(),
    health: {
      nextUpdateBy: "2024-08-12T13:00:00.000Z",
      problems: ["The morning scan did not run on 2024-08-09."],
    },
    now: new Date("2024-08-10T12:00:00Z"),
  });
  assert.equal(feed.health?.nextUpdateBy, "2024-08-12T13:00:00.000Z");
  assert.deepEqual(feed.health?.problems, ["The morning scan did not run on 2024-08-09."]);
  assert.equal(build(ledger).health, null);
  const js = readFileSync(new URL("../app/app.js", import.meta.url), "utf8");
  assert.match(js, /function healthBanner/);
  assert.match(js, /The desk has stopped running/);
});
