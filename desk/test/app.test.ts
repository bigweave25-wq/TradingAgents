import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Ledger } from "../src/core/db.ts";
import type { OutcomeStatus } from "../src/core/types.ts";
import type { ScoreboardSummary, StrategyState } from "../src/lab/scoreboardRound.ts";
import {
  appBuildHash,
  appFeed,
  appStatus,
  lessonOf,
  MIN_GRADED_FOR_STATS,
  writeAppSite,
} from "../src/report/app.ts";
import { appScoreboard } from "../src/report/scoreboard.ts";
import { CONFIG, series } from "./helpers.ts";

const SPY = series(40, (i) => 500 + i, "2024-07-01");
const d = (i: number) => SPY[i]?.date ?? "";

function idea(
  ledger: Ledger,
  i: number,
  symbol: string,
  score: number,
  outcome?: [OutcomeStatus, number],
  recipeId = "r@x",
  status: "alerted" | "shadow" = "alerted",
) {
  const id = `${d(i)}:${symbol}:${recipeId}`;
  ledger.addProposal(
    {
      id,
      runId: "r",
      recipeId,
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
    status,
  );
  if (status === "alerted")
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

const build = (ledger: Ledger, now = new Date("2024-08-10T12:00:00Z"), swingIds?: string[]) =>
  appFeed({
    ideas: ledger.proposals(),
    graded: ledger.graded(),
    tickets: ledger.tickets(),
    config: CONFIG,
    spy: SPY,
    ivan: ledger.verdictsBy("ivan"),
    market: "SPY uptrend: longs first",
    bars: new Map([["AAA", SPY]]),
    now,
    ...(swingIds ? { swingIds } : {}),
  });

// 10 AM New York on the session that d(20)'s plans trade in (d(21), a trading day).
const ON_D21 = new Date(`${d(21)}T14:00:00Z`);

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

test("today shows this session's alerts, strongest first, with a 1-10 score and chart bars", () => {
  const ledger = new Ledger(":memory:");
  idea(ledger, 1, "OLD", 1, ["stop", -1]);
  idea(ledger, 20, "AAA", 3);
  idea(ledger, 20, "BBB", 9);
  const f = build(ledger, ON_D21);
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

function tagged(ledger: Ledger, i: number, symbol: string, recipeId: string, status = "alerted") {
  return idea(ledger, i, symbol, 5, undefined, recipeId, status as "alerted" | "shadow");
}

test("Today holds only this session's morning plans and intraday ideas; the rest stay one tap away", () => {
  const ledger = new Ledger(":memory:");
  idea(ledger, 20, "MRN", 5);
  tagged(ledger, 20, "INT", "r@x~intraday");
  tagged(ledger, 20, "MOON", "moonshot@1");
  tagged(ledger, 20, "BTC/USD", "r@x~crypto");
  // An evening swing alert drawn from the session's own bar: kept as a shadow idea, sent all the same.
  const swing = tagged(ledger, 21, "SWG", "r@x", "shadow");
  // Six morning plans for the session: the sixth still gets a card.
  for (const s of ["A1", "A2", "A3", "A4", "A5"]) idea(ledger, 20, s, 1);
  const f = build(ledger, ON_D21, [swing]);
  const today = f.today.map((i) => i.symbol);
  assert.equal(today.length, 5);
  assert.ok(today.includes("MRN") && today.includes("INT"), today.join(","));
  for (const s of ["MOON", "BTC/USD", "SWG"]) assert.ok(!today.includes(s), s);
  // Every alert sent has a card: today's or earlier's.
  const all = new Set([...f.today, ...f.recent].map((i) => i.symbol));
  for (const s of ["MRN", "INT", "MOON", "BTC/USD", "SWG", "A1", "A2", "A3", "A4", "A5"])
    assert.ok(all.has(s), s);
  // The session's own ideas are not "No answer" yet: the cutoff is this session's.
  assert.equal(f.cutoff.session, d(21));
  // After the close, Today moves to the next session, and the swing alert never takes it over early.
  const evening = build(ledger, new Date(`${d(21)}T22:00:00Z`), [swing]);
  assert.equal(evening.cutoff.session, d(22));
  assert.deepEqual(evening.today, []);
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
  // The new cache is filled past the browser's HTTP cache, or it could hold the last build's files.
  assert.match(sw, /addAll\(SHELL\.map\(\(u\) => new Request\(u, \{ cache: "reload" \}\)\)\)/);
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

test("the scoreboard card in the app feed is aggregates only and null until the scoreboard has run", () => {
  const ledger = new Ledger(":memory:");
  idea(ledger, 1, "UP1", 5, ["stop", -1]);
  const state = (name: string, over: Partial<StrategyState> = {}): StrategyState => ({
    strategy: `${name}@1`,
    name,
    classes: ["stocks"],
    tooFew: false,
    tier: "unproven",
    tierInForce: "unproven",
    tierSince: "2024-08-01",
    pending: null,
    score: 30,
    scoreRaw: 41,
    confidence: "Very low (failed the recent-half check)",
    capReason: null,
    n: 22,
    avgR: 0.1,
    floor: -0.1,
    cumR: 2.2,
    replay: null,
    size: { multiplier: 1, trimmed: false, reason: "base" },
    ...over,
  });
  const summary: ScoreboardSummary = {
    asOf: "2024-08-10",
    mode: "shadow",
    states: [
      state("rico-breakout-long"),
      state("dip-buy", { tierInForce: "reject", tier: "reject", scoreRaw: 3, score: 3 }),
    ],
    changes: [],
    cells: { scored: 4, tooFew: 1 },
    nextStepDate: "2024-09-07",
  };
  const input = {
    ideas: ledger.proposals(),
    graded: ledger.graded(),
    tickets: ledger.tickets(),
    config: CONFIG,
    spy: SPY,
    ivan: [],
    market: null,
    bars: new Map(),
    now: new Date("2024-08-10T12:00:00Z"),
  };
  assert.equal(appFeed(input).scoreboard, null, "off or not run yet");
  const feed = appFeed({ ...input, scoreboard: appScoreboard(summary) });
  assert.equal(feed.scoreboard?.mode, "shadow");
  assert.equal(feed.scoreboard?.barMet, false);
  assert.equal(feed.scoreboard?.headline, "No strategy has proven an edge yet.");
  assert.deepEqual(feed.scoreboard?.losers, ["dip-buy"]);
  const json = JSON.stringify(feed.scoreboard);
  for (const key of ["symbol", "ticker", "fill", "chat", "entry", "stop", "target", "level"])
    assert.doesNotMatch(json, new RegExp(`"[^"]*${key}[^"]*":`, "i"), key);
  for (const symbol of [...CONFIG.watchlist, "UP1"]) assert.ok(!json.includes(symbol), symbol);
  // The phone app draws it under Market mood, and says in words that it moves no money.
  const js = readFileSync(new URL("../app/app.js", import.meta.url), "utf8");
  assert.match(js, /function scoreboardCard/);
  assert.match(js, /Ranked in shadow; no money is moved by this score\./);
  assert.match(js, /Strategy scoreboard/);
});
