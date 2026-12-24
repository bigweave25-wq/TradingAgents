import assert from "node:assert/strict";
import { test } from "node:test";
import { writeRule } from "../src/agents/ruleWriter.ts";
import { Ledger } from "../src/core/db.ts";
import type { Bar, Proposal } from "../src/core/types.ts";
import { customRecipe, evalExpr, parseRule } from "../src/engine/customRule.ts";
import { type GradePlan, gradeDay, gradeHold } from "../src/engine/grade.ts";
import {
  LIBRARY_SETUPS,
  libraryRecipe,
  libraryRecipes,
  mirror,
  needOf,
  STRATEGIES,
  strategy,
  teamRecipe,
} from "../src/engine/library.ts";
import { runSetup } from "../src/engine/setups.ts";
import { cryptoScan } from "../src/flow/crypto.ts";
import { holdsOf } from "../src/flow/review.ts";
import {
  nextRuleNum,
  passedRuleRecipes,
  queueRule,
  rulesText,
  saveRule,
  takeQueuedRule,
} from "../src/flow/rules.ts";
import { replay } from "../src/lab/backtest.ts";
import { councilVote, councilWeekly, formCouncil, loadCouncil, type Member } from "../src/lab/council.ts";
import { DOCTOR, diagnose, doctorSymbols } from "../src/lab/doctor.ts";
import {
  type Candidate,
  harshCosts,
  LAB,
  type LabGroup,
  type LabReport,
  lockFrom,
  lookAheadCheck,
  refinements,
  regimeLookup,
  regimeMap,
  runLab,
  walkForwardGate,
} from "../src/lab/lab.ts";
import { testRule } from "../src/lab/ruleTest.ts";
import { bar, CONFIG, fakeProvider, series } from "./helpers.ts";

/** A random walk with the odd gap day on heavy volume, so every rule in the library gets a chance. */
function walk(n: number, seed: number, start = 50, firstDate = "2018-01-01"): Bar[] {
  let s = seed;
  const rnd = () => {
    s = (s * 16807) % 2147483647;
    return s / 2147483647;
  };
  const out: Bar[] = [];
  let c = start;
  const d = new Date(`${firstDate}T12:00:00Z`);
  while (out.length < n) {
    const day = d.getUTCDay();
    if (day !== 0 && day !== 6) {
      const jump = rnd() < 0.04 ? (rnd() < 0.5 ? -0.07 : 0.07) : 0;
      const o = c * (1 + jump + (rnd() - 0.5) * 0.03);
      c = o * (1 + (rnd() - 0.5) * 0.05 + jump * 0.4) * (1 + Math.sin(out.length / 60) * 0.004);
      const h = Math.max(o, c) * (1 + rnd() * 0.02);
      const l = Math.min(o, c) * (1 - rnd() * 0.02);
      const v = 2e6 * (jump !== 0 ? 4 : 0.5 + rnd() * 1.5);
      out.push({ date: d.toISOString().slice(0, 10), open: o, high: h, low: l, close: c, volume: v });
    }
    d.setUTCDate(d.getUTCDate() + 1);
  }
  return out;
}

// --- The library ---

test("the library has 30 rules, each tested long and short, with unique names", () => {
  assert.equal(STRATEGIES.length, 30);
  assert.equal(new Set(STRATEGIES.map((s) => s.name)).size, 30);
  const recipes = libraryRecipes();
  assert.equal(recipes.length, 60);
  assert.equal(new Set(recipes.map((r) => r.id)).size, 60);
  for (const r of recipes) {
    assert.equal(r.agent, "lab");
    assert.ok(needOf(r) >= (strategy(r.genes.setup)?.need ?? 0));
  }
});

test("every rule fires on a lively price history, long and short", () => {
  const bars = walk(1500, 11);
  for (const s of STRATEGIES)
    for (const side of ["long", "short"] as const) {
      const recipe = libraryRecipe(s, side);
      const setup = LIBRARY_SETUPS[s.name];
      assert.ok(setup, s.name);
      let fired = 0;
      for (let t = 300; t < bars.length && fired === 0; t++)
        if (setup("ABC", bars.slice(0, t + 1), recipe)) fired++;
      assert.ok(fired > 0, `${s.name} ${side} never fired`);
    }
});

test("a short reads the mirror image: a long on the mirror fires exactly when the short does", () => {
  const bars = walk(700, 5);
  const twice = mirror(mirror(bars));
  for (const [i, b] of bars.entries()) assert.ok(Math.abs((twice[i] as Bar).close - b.close) < 1e-9);
  const m = mirror(bars);
  assert.ok(m.every((b) => b.high >= b.low && b.high >= Math.max(b.open, b.close) - 1e-12));
  for (const s of STRATEGIES.slice(0, 10)) {
    for (let t = 400; t < bars.length; t += 7) {
      const view = bars.slice(0, t + 1);
      const short = LIBRARY_SETUPS[s.name]?.("X/USD", view, libraryRecipe(s, "short"));
      const longOnMirror = LIBRARY_SETUPS[s.name]?.("X/USD", mirror(view), libraryRecipe(s, "long"));
      assert.equal(short === null, longOnMirror === null, `${s.name} at ${t}`);
    }
  }
});

test("a rule reads only the bars it is given: later bars never change an earlier day", () => {
  const bars = walk(900, 3);
  for (const s of STRATEGIES) {
    const r = libraryRecipe(s, "long");
    for (let t = 400; t < 900; t += 50) {
      const a = runSetup("ABC", bars.slice(0, t + 1), r);
      const b = runSetup(
        "ABC",
        bars.slice(0, t + 1).map((x) => ({ ...x })),
        r,
      );
      assert.deepEqual(a, b);
    }
  }
});

test("a team-up fires only when every member fires, and needs the most bars any member needs", () => {
  const bars = walk(1500, 11);
  const a = libraryRecipe(strategy("donchian-20") as (typeof STRATEGIES)[number], "long");
  const b = libraryRecipe(strategy("momentum-6m") as (typeof STRATEGIES)[number], "long");
  const team = teamRecipe([a, b]);
  assert.deepEqual(team.genes.team, ["donchian-20", "momentum-6m"]);
  assert.equal(needOf(team), Math.max(needOf(a), needOf(b)));
  let both = 0;
  for (let t = 300; t < bars.length; t++) {
    const view = bars.slice(0, t + 1);
    const ia = runSetup("ABC", view, a);
    const ib = runSetup("ABC", view, b);
    const it = runSetup("ABC", view, team);
    assert.equal(it !== null, ia !== null && ib !== null, `day ${t}`);
    if (it) {
      both++;
      assert.equal(it.recipeId, team.id);
    }
  }
  assert.ok(both > 0, "the pair never agreed");
});

// --- Grading the new entries and exits ---

const NO_COST = { slippageBps: 0, commissionPerShare: 0 };
const PULL: GradePlan = {
  side: "long",
  entryLow: 99,
  entryHigh: 99,
  stop: 97,
  target1: 103,
  target2: 105,
  shares: 10,
  anchor: "pullback",
};

test("a pullback entry is a limit: filled only if price comes back to it", () => {
  assert.equal(gradeDay("p", PULL, bar("d", 100, 101, 99.5, 100.5), NO_COST).status, "no_fill");
  const filled = gradeDay("p", PULL, bar("d", 100, 101, 98.5, 100.5), NO_COST);
  assert.equal(filled.fill, 99);
  assert.equal(filled.status, "close");
  // Opening below a buy limit fills at the open, the better price.
  assert.equal(gradeDay("p", PULL, bar("d", 98.6, 100, 98.2, 99.5), NO_COST).fill, 98.6);
  // Opening through the stop: the setup is broken, so no trade.
  assert.equal(gradeDay("p", PULL, bar("d", 96, 97, 95, 96.5), NO_COST).status, "expired");
});

test("time and trailing exits ignore the targets; the trail ratchets the stop", () => {
  const plan: GradePlan = { ...PULL, anchor: undefined, entryHigh: 99.5, exit: "time" };
  const days = [bar("d1", 99, 110, 98.5, 108), bar("d2", 108, 112, 107, 111), bar("d3", 111, 113, 110, 112)];
  const timed = gradeHold("p", plan, days, NO_COST, "worst", 3);
  assert.equal(timed.status, "close", "a big run past both targets is held to the end");
  assert.equal(timed.exit, 112);
  const trail = gradeHold(
    "p",
    { ...plan, exit: "trail" },
    [bar("d1", 99, 104, 98.5, 104), bar("d2", 104, 105, 100, 101), bar("d3", 101, 106, 100, 105)],
    NO_COST,
    "worst",
    3,
  );
  // Risk 2.5 from 99.5: after day 1 the stop trails to 104 - 2.5 = 101.5, hit on day 2.
  assert.equal(trail.status, "stop");
  assert.equal(trail.exit, 101.5);
});

// --- The luck filter ---

test("harsh costs: wider at the open, wider for small caps, borrow for shorts, a fee for crypto", () => {
  const p = {
    side: "long",
    anchor: undefined,
    why: "breakout",
    lastClose: 50,
    avgVolume: 5e6,
  } as unknown as Proposal;
  const large = harshCosts("large", { slippageBps: 5, commissionPerShare: 0 });
  assert.equal(large(p, 1).slippageBps, 15);
  assert.equal(large({ ...p, anchor: "open" }, 1).slippageBps, 25);
  assert.equal(harshCosts("small", NO_COST)(p, 1).slippageBps, 30);
  assert.equal(large(p, 5).commissionPerShare, 0);
  const shortCost = large({ ...p, side: "short" }, 5).commissionPerShare;
  assert.ok(shortCost > 0 && shortCost > large({ ...p, side: "short" }, 1).commissionPerShare);
  const crypto = harshCosts("crypto", NO_COST)(p, 1);
  assert.equal(crypto.slippageBps, 25);
  assert.ok(Math.abs(crypto.commissionPerShare - 50 * 0.0025) < 1e-9);
});

test("market conditions: a long rise is bull, a long fall is bear", () => {
  const up = series(300, (i) => 50 + i * 0.3, "2020-01-01");
  const down = series(300, (i) => 150 - i * 0.3, "2020-01-01");
  assert.equal(regimeMap(up).get((up.at(-1) as Bar).date), "bull");
  assert.equal(regimeMap(down).get((down.at(-1) as Bar).date), "bear");
  const look = regimeLookup(regimeMap(up));
  assert.equal(look("2030-01-01"), "bull", "a later date uses the last known condition");
  assert.equal(look("2010-01-01"), null);
});

/** A lab group over a few lively stocks, SPY rising gently. */
function group(market: "large" | "crypto" = "large"): LabGroup {
  const spy = walk(1300, 99, 300, "2019-01-01").map((b, i) => ({
    ...b,
    close: 300 + i * 0.2,
    open: 300 + i * 0.2,
    high: 301 + i * 0.2,
    low: 299 + i * 0.2,
  }));
  const s = new Map<string, Bar[]>([
    ["AAA", walk(1300, 11, 50, "2019-01-01")],
    ["BBB", walk(1300, 17, 80, "2019-01-01")],
    ["CCC", walk(1300, 23, 30, "2019-01-01")],
  ]);
  const regimes = regimeMap(spy);
  return {
    market,
    series: s,
    from: (spy[260] as Bar).date,
    to: (spy.at(-2) as Bar).date,
    testFrom: (spy[760] as Bar).date,
    config: CONFIG,
    spy,
    regimeOf: regimeLookup(regimes),
    calendar: spy.map((b) => b.date),
  };
}

test("the walk-forward gate keeps only trades in conditions that had already won", () => {
  const g = group();
  const r = libraryRecipe(strategy("donchian-20") as (typeof STRATEGIES)[number], "long");
  const trades = replay(r, g.series, g.config, g.from, g.to, null);
  const kept = walkForwardGate(trades, g.regimeOf, g.testFrom, g.to);
  for (const t of kept) assert.ok(t.proposal.basedOn >= g.testFrom, "nothing before the test window");
  assert.ok(kept.length <= trades.length);
});

test("the look-ahead check passes for a library rule", () => {
  const g = group();
  const r = libraryRecipe(strategy("rsi2-bounce") as (typeof STRATEGIES)[number], "long");
  assert.equal(lookAheadCheck(r, g, harshCosts("large", g.config.costs)), "ok");
});

test("refinements try every other entry and exit; a trail on a one-day rule holds three days", () => {
  const r = libraryRecipe(strategy("nr7-break") as (typeof STRATEGIES)[number], "long");
  const vs = refinements(r);
  assert.equal(vs.length, 8);
  assert.equal(new Set(vs.map((v) => v.id)).size, 8);
  for (const v of vs.filter((x) => x.genes.exit === "trail")) assert.equal(v.genes.holdDays, 3);
});

test("a small lab run records every try, judges with every try counted, and is quick", () => {
  const ledger = new Ledger(":memory:");
  const g = group();
  const picks = ["donchian-20", "rsi2-bounce", "nr7-break", "ibs-low", "momentum-6m"];
  const recipes = libraryRecipes().filter((r) => picks.includes(r.genes.setup));
  const started = Date.now();
  const report = runLab({ groups: [g], ledger, recipes, mcRuns: 5 });
  const seconds = (Date.now() - started) / 1000;
  assert.ok(report.candidates.length >= recipes.length);
  assert.equal(report.trials, new Set(ledger.trials().map((t) => t.genes)).size);
  assert.ok(ledger.trials().every((t) => t.kind === "lab"));
  for (const c of report.candidates) {
    assert.ok(c.verdict === "survivor" || c.reason.length > 0);
    assert.ok(c.oos.from >= g.testFrom);
  }
  for (const c of report.survivors) {
    assert.equal(c.verdict, "survivor");
    assert.ok(
      (c.lock.avgR ?? 0) > 0 && c.lock.trades >= LAB.minLockTrades,
      "survivors win in the lock box too",
    );
  }
  for (const c of report.candidates) assert.equal(c.pick.trades + c.lock.trades, c.oos.trades);
  assert.ok(seconds < 60, `took ${seconds}s`);
});

test("the lock box is the newest 12 months, or half the out-of-sample span when that is short", () => {
  assert.equal(lockFrom({ testFrom: "2018-01-01", to: "2025-12-31" }), "2024-12-31");
  assert.equal(lockFrom({ testFrom: "2025-01-01", to: "2026-01-01" }), "2025-07-02");
});

test("every Doctor replay is logged as a try", () => {
  const ledger = new Ledger(":memory:");
  const r = libraryRecipe(strategy("donchian-20") as (typeof STRATEGIES)[number], "long");
  const g = group();
  const dates = g.calendar.filter((d) => d >= g.testFrom).slice(0, 12);
  // Four ideas a day: the window's 40 ideas are the ten newest whole days.
  const graded = dates.flatMap((d) =>
    ["AAA", "BBB", "CCC", "DDD"].map((symbol) => ({
      proposal: { symbol },
      worst: { fill: 1, tradeDate: d, r: 0 },
    })),
  );
  const fake = Object.assign(Object.create(Ledger.prototype), {
    graded: () => graded,
    addTrial: (t: Parameters<Ledger["addTrial"]>[0]) => ledger.addTrial(t),
  }) as Ledger;
  const d = diagnose({ recipe: r, ledger: fake, series: g.series, regimeBars: null, config: g.config });
  assert.ok(d);
  const trials = ledger.trials();
  assert.ok(trials.length >= 2, "the recipe as it is plus its one-change variants");
  assert.ok(trials.every((t) => t.kind === "doctor"));
  assert.equal(d.from, dates[2]);
});

test("the Doctor reads whole days and replays the stocks the recipe traded, not one busy day", () => {
  const ledgerOf = (rows: { date: string; symbol: string; fill?: number | null }[]) =>
    Object.assign(Object.create(Ledger.prototype), {
      graded: () =>
        rows.map((r) => ({
          proposal: { symbol: r.symbol },
          worst: { fill: r.fill === undefined ? 1 : r.fill, tradeDate: r.date, r: 0 },
        })),
    }) as Ledger;
  const day = (date: string, n: number, from = 0) =>
    Array.from({ length: n }, (_, i) => ({ date, symbol: `S${String(from + i).padStart(3, "0")}` }));
  // Fifty ideas from one afternoon are one day's evidence: too little to diagnose.
  assert.deepEqual(doctorSymbols(ledgerOf(day("2027-01-11", 50)), "r"), []);
  const week = [
    ...day("2027-01-04", 30, 900),
    ...["2027-01-05", "2027-01-06", "2027-01-07", "2027-01-08"].flatMap((d) => day(d, 2)),
    ...day("2027-01-11", 90, 100),
    { date: "2027-01-11", symbol: "NOFILL", fill: null },
  ];
  const symbols = doctorSymbols(ledgerOf(week), "r");
  assert.equal(symbols.length, DOCTOR.maxSymbols);
  assert.equal(new Set(symbols).size, symbols.length);
  assert.ok(symbols.includes("S000") && symbols.some((s) => s >= "S185"), "spread over the whole list");
  assert.ok(!symbols.some((s) => s >= "S900"), "five whole days are enough, so the older one is left out");
  assert.ok(!symbols.includes("NOFILL"));
});

// --- The council ---

const STEADY = series(260, (i) => 30 + i * 0.1, "2023-01-02");

function member(name: string, setup: string, side: "long" | "short", avgR = 0.2): Member {
  const r = libraryRecipe(strategy(setup) as (typeof STRATEGIES)[number], side, {}, `-${name}`);
  return {
    recipe: r,
    market: "large",
    regimes: ["bull"],
    labTrades: 40,
    labAvgR: avgR,
    joined: "2024-01-01",
  };
}

test("the council picks by plain majority, and only members whose conditions it is today vote", () => {
  const bars = new Map([["UPP", STEADY]]);
  const a = member("a", "momentum-6m", "long", 0.3);
  const b = member("b", "ma-pullback", "long", 0.5);
  assert.ok(
    runSetup("UPP", STEADY, a.recipe) && runSetup("UPP", STEADY, b.recipe),
    "both fire on a steady rise",
  );
  const one = councilVote([a], bars, "bull");
  assert.equal(one.picks.length, 0, "one vote is not enough");
  const two = councilVote([a, b], bars, "bull");
  assert.equal(two.picks.length, 1);
  assert.equal(two.picks[0]?.lead.recipe.id, b.recipe.id, "levels from the member with the best lab record");
  assert.equal(councilVote([a, b], bars, "bear").voting.length, 0, "not their conditions: no vote");
  const crypto = { ...a, market: "crypto" as const };
  assert.equal(
    councilVote([crypto, b], bars, "bull").picks.length,
    0,
    "a crypto rule does not vote on a stock",
  );
});

function candidate(name: string, setup: string): Candidate {
  const m = member(name, setup, "long");
  return {
    recipe: m.recipe,
    market: "large",
    kind: "single",
    allTrades: 60,
    oos: { trades: 40, avgR: 0.2, totalR: 8, winRate: 0.5, maxDrawdownR: 3, from: "2022-01-01" },
    pick: { trades: 28, avgR: 0.2 },
    lock: { trades: 12, avgR: 0.2, from: "2023-01-01" },
    regimes: ["bull"],
    byRegime: {
      bull: { trades: 40, avgR: 0.2 },
      bear: { trades: 0, avgR: null },
      chop: { trades: 0, avgR: null },
    },
    dsr: 0.97,
    bootLow: 0.05,
    sharpe: 1.2,
    haircut: 1,
    spySharpe: 0.8,
    mc: 0.8,
    lookAhead: "ok",
    verdict: "survivor",
    reason: "survived every check",
  };
}

const report = (survivors: Candidate[]): LabReport => ({
  at: "2025-01-04T03:00:00Z",
  markets: [],
  trials: 100,
  candidates: survivors,
  survivors,
});

test("the council seats the top survivors, keeps reserves, and drops members that fail a retest", () => {
  const ledger = new Ledger(":memory:");
  const all = STRATEGIES.slice(0, 12).map((s, i) => candidate(`c${i}`, s.name));
  const changes = formCouncil(ledger, report(all));
  const c = loadCouncil(ledger);
  assert.equal(c?.members.length, LAB.councilSize);
  assert.equal(c?.reserves.length, 2);
  assert.equal(changes.filter((x) => x.action === "joined").length, LAB.councilSize);
  const again = formCouncil(ledger, report(all.slice(1)));
  assert.deepEqual(
    again.filter((x) => x.action === "left").map((x) => x.recipeId),
    [all[0]?.recipe.id],
  );
});

test("the kill rule benches a council member 8R below its best and a reserve takes the seat", () => {
  const ledger = new Ledger(":memory:");
  const all = STRATEGIES.slice(0, 11).map((s, i) => candidate(`k${i}`, s.name));
  formCouncil(ledger, report(all));
  const victim = all[0]?.recipe;
  assert.ok(victim);
  for (const [i, r] of [1, -3, -3, -3].entries()) {
    const day = `2025-02-0${i + 3}`;
    const id = `${day}:ABC:${victim.id}`;
    ledger.addProposal(
      {
        id,
        runId: "r",
        recipeId: victim.id,
        agent: "council",
        symbol: "ABC",
        side: "long",
        basedOn: day,
        entryLow: 10,
        entryHigh: 10.2,
        stop: 9.5,
        target1: 11.5,
        target2: 12,
        atr: 1,
        lastClose: 10,
        avgVolume: 1e7,
        score: 1,
        why: "w",
      },
      0,
      "shadow",
    );
    ledger.saveOutcome({
      proposalId: id,
      order: "worst",
      tradeDate: day,
      status: "close",
      fill: 10,
      exit: 10,
      r,
      pnl: 0,
    });
  }
  const changes = councilWeekly(ledger);
  assert.deepEqual(
    changes.map((c) => [c.action, c.recipeId]),
    [
      ["benched", victim.id],
      ["joined", all[10]?.recipe.id],
    ],
  );
  assert.ok(!loadCouncil(ledger)?.members.some((m) => m.recipe.id === victim.id));
});

test("the review knows a council pick's hold from its recipe id", () => {
  const holds = holdsOf([{ id: "x", genes: { holdDays: 4 } }]);
  assert.equal(holds("council-h5"), 5);
  assert.equal(holds("council-h1"), 1);
  assert.equal(holds("x"), 4);
  assert.equal(holds("unknown"), 1);
});

// --- Snapshots ---

test("the data behind an idea is saved once and comes back exactly", () => {
  const ledger = new Ledger(":memory:");
  const r = libraryRecipe(strategy("donchian-20") as (typeof STRATEGIES)[number], "long");
  const bars = walk(300, 2);
  ledger.saveSnapshot("p1", r, bars);
  ledger.saveSnapshot("p1", r, bars.slice(0, 10));
  const back = ledger.snapshot("p1");
  assert.deepEqual(back?.recipe, r);
  assert.deepEqual(back?.bars, bars);
  assert.equal(ledger.snapshot("nope"), null);
});

test("a custom rule written like donchian-20 fires on exactly the days the library's donchian-20 does", () => {
  const g = group();
  const lib = libraryRecipe(strategy("donchian-20") as (typeof STRATEGIES)[number], "long");
  const draft = parseRule({
    side: "long",
    conditions: [
      { left: { kind: "value", of: "close" }, op: "above", right: { kind: "highest", of: "high", n: 20 } },
      { left: { kind: "value", of: "close" }, op: "above", right: { kind: "sma", of: "close", n: 50 } },
    ],
    summary: "close at a new 20-day high, above its 50-day average",
  });
  assert.ok(typeof draft !== "string", String(draft));
  const mine = customRecipe(draft, 1);
  let fired = 0;
  for (const bars of g.series.values())
    for (let i = 200; i < bars.length; i += 3) {
      const upTo = bars.slice(0, i + 1);
      const a = runSetup("AAA", upTo, lib);
      const b = runSetup("AAA", upTo, mine);
      assert.equal(b !== null, a !== null, `same day, same answer (${(bars[i] as Bar).date})`);
      if (a) fired++;
    }
  assert.ok(fired > 5, "the fixture has breakouts");
  const result = testRule(mine, [g], new Ledger(":memory:"), 20);
  assert.equal(result.lines.length, 1);
  assert.match(result.lines[0] as string, /^Large caps and ETFs: (failed|PASSED)/);
});

test("a custom rule's fields are checked before anything uses them", () => {
  const ok = {
    side: "short",
    conditions: [{ left: { kind: "rsi", n: 14 }, op: "above", right: { kind: "number", value: 80 } }],
    holdDays: 2,
  };
  const d = parseRule(ok);
  assert.ok(typeof d !== "string");
  assert.equal(d.holdDays, 2);
  assert.equal(d.stopAtr, 1);
  assert.match(String(parseRule({ ...ok, side: "up" })), /side/);
  assert.match(String(parseRule({ ...ok, conditions: [] })), /no conditions/);
  assert.match(
    String(
      parseRule({ ...ok, conditions: [{ ...ok.conditions[0], left: { kind: "sma", of: "close", n: 999 } }] }),
    ),
    /length/,
  );
  assert.match(
    String(parseRule({ ...ok, conditions: [{ ...ok.conditions[0], left: { kind: "eval", code: "x" } }] })),
    /unknown kind/,
  );
  assert.match(String(parseRule({ ...ok, holdDays: 30 })), /hold/);
  assert.match(String(parseRule({ ...ok, stopAtr: 9 })), /stop/);
  const bars = series(60, (i) => 100 + i);
  assert.equal(evalExpr({ kind: "highest", of: "high", n: 3 }, bars), 158 + 1, "the 3 bars before the last");
  assert.equal(evalExpr({ kind: "value", of: "close", ago: 1 }, bars), 158);
  assert.ok(Math.abs((evalExpr({ kind: "change", n: 10 }, bars) ?? 0) - (159 / 149 - 1) * 100) < 1e-9);
  assert.equal(evalExpr({ kind: "rsi", n: 14 }, bars), 100, "only gains");
});

test("the rule writer: a readable rule comes back checked; an untestable one says why", async () => {
  const spent: number[] = [];
  const budget = {
    allowed: () => true,
    record: (u: { output_tokens: number }) => spent.push(u.output_tokens),
  };
  const reply = (body: unknown) => async () =>
    ({
      content: [{ type: "text", text: JSON.stringify(body) }],
      stop_reason: "end_turn",
      usage: { input_tokens: 10, output_tokens: 20 },
    }) as never;
  const good = await writeRule("buy new 20 day highs", {
    create: reply({
      ok: true,
      problem: null,
      side: "long",
      conditions: [
        {
          left: { kind: "value", of: "close", n: null, ago: null, value: null },
          op: "above",
          right: { kind: "highest", of: "high", n: 20, ago: null, value: null },
          times: null,
        },
      ],
      holdDays: null,
      stopAtr: null,
      target1R: null,
      summary: "Buy when the close makes a new 20-day high.",
    }),
    model: "m",
    budget,
  });
  assert.equal(good.problem, null);
  assert.equal(good.draft?.conditions.length, 1);
  assert.deepEqual(spent, [20], "the call is priced into the month's AI spend");
  const bad = await writeRule("buy after good earnings", {
    create: reply({
      ok: false,
      problem: "Earnings results aren't in the daily prices.",
      side: "long",
      conditions: [],
      holdDays: null,
      stopAtr: null,
      target1R: null,
      summary: "",
    }),
    model: "m",
    budget,
  });
  assert.equal(bad.draft, null);
  assert.match(bad.problem ?? "", /Earnings/);
  const off = await writeRule("x", { create: null, model: "m", budget });
  assert.match(off.problem ?? "", /AI key/);
});

test("rules queue three at a time and only passed ones join the lab's full retest", () => {
  const ledger = new Ledger(":memory:");
  assert.ok(queueRule(ledger, "a"));
  assert.ok(queueRule(ledger, "b"));
  assert.ok(queueRule(ledger, "c"));
  assert.equal(queueRule(ledger, "d"), false);
  assert.equal(takeQueuedRule(ledger), "a");
  const draft = parseRule({
    side: "long",
    conditions: [{ left: { kind: "rsi", n: 2 }, op: "below", right: { kind: "number", value: 10 } }],
    summary: "RSI(2) under 10",
  });
  assert.ok(typeof draft !== "string");
  const base = { text: "t", draft, recipeId: "x", testedAt: "2026-12-16", lines: [] };
  saveRule(ledger, { ...base, num: nextRuleNum(ledger), verdict: "failed" });
  saveRule(ledger, { ...base, num: nextRuleNum(ledger), verdict: "passed" });
  assert.deepEqual(
    passedRuleRecipes(ledger).map((r) => r.name),
    ["my-rule-2-long"],
  );
  assert.match(rulesText(ledger), /#2 PASSED: RSI\(2\) under 10/);
  assert.match(rulesText(ledger), /2 waiting/);
});

test("the crypto council votes on the pairs in the nightly crypto scan, in shadow only", async () => {
  const ledger = new Ledger(":memory:");
  try {
    const crypto = (m: Member): Member => ({ ...m, market: "crypto" });
    const members = [
      crypto(member("a", "momentum-6m", "long", 0.3)),
      crypto(member("b", "ma-pullback", "long", 0.5)),
      member("stock", "momentum-6m", "long", 0.4),
    ];
    ledger.setState(
      "council:state",
      JSON.stringify({ formed: "2024-01-01", members, reserves: [], changes: [] }),
    );
    const btc = STEADY.map((b) => ({ ...b }));
    const last = btc.at(-1)?.date ?? "";
    const result = await cryptoScan({
      ledger,
      config: { ...CONFIG, crypto: { symbols: ["BTC/USD"], riskPerTradePct: 0.25, maxPerDay: 2 } },
      recipes: [],
      provider: fakeProvider(new Map([["BTC/USD", btc]])),
      now: new Date(`${last}T23:59:00Z`),
    });
    const c = result.council;
    assert.ok(c, "the crypto members sat");
    assert.equal(c.members, 2, "only the crypto members vote on pairs");
    assert.equal(c.voting, 2, "BTC's own trend sets their conditions");
    assert.equal(c.logged, 1, "two for, none against: one council pick");
    assert.equal(result.ideas.length, 0, "the council never sends an idea");
    const pick = ledger.proposals().find((p) => p.agent === "council");
    assert.equal(pick?.symbol, "BTC/USD");
    assert.equal(pick?.status, "shadow");
  } finally {
    ledger.close();
  }
});
