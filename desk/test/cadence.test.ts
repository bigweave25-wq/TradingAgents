import assert from "node:assert/strict";
import { test } from "node:test";
import { INTRADAY_SUFFIX } from "../src/core/buckets.ts";
import { Ledger } from "../src/core/db.ts";
import type { Proposal, Recipe } from "../src/core/types.ts";
import { lastUpgrade, markUpgrade, nextUpgrade, UPGRADE_DAYS, upgradeDue } from "../src/flow/cadence.ts";
import { saveVotes, type VoteScore, voteWeight, WEIGHT } from "../src/flow/debate.ts";
import {
  adoptWeightsIfDue,
  blendWeight,
  effectiveVotes,
  liveWeightBook,
  SCORECARD,
  scorecardLines,
  weightsFor,
  weightsIn,
} from "../src/flow/scorecards.ts";
import { preFor } from "../src/flow/scoring.ts";
import { type LeagueChange, type LeagueRow, runLeague, upgradeSide } from "../src/lab/league.ts";
import { GATE, type GateTrade, gateCells, heldBack, splitByMonth, updateGate } from "../src/lab/moodGate.ts";
import {
  clusteredT,
  PAIRED,
  type Pair,
  pairedNeedT,
  pairedVerdict,
  pairTrades,
  tCritical,
} from "../src/lab/paired.ts";
import { seeded } from "../src/lab/stats.ts";
import { moodReport } from "../src/report/moods.ts";
import type { Mood } from "../src/risk/mood.ts";
import { CONFIG, recipe } from "./helpers.ts";

const score = (n: number, edge: number | null): VoteScore => ({
  seat: "dayLong",
  take: { n: Math.ceil(n / 2), avgR: edge === null ? null : edge / 2 },
  pass: { n: Math.floor(n / 2), avgR: edge === null ? null : -edge / 2 },
  edge,
});

test("a mood weight starts at the overall weight and moves toward the mood's record only with enough votes", () => {
  const overall = score(60, 0.3);
  const w0 = voteWeight(overall);
  assert.equal(blendWeight(overall, null), w0, "no record in the mood: the overall weight");
  assert.equal(
    blendWeight(overall, score(SCORECARD.moodMin - 1, 3)),
    w0,
    "too few votes in the mood: unchanged",
  );
  const some = blendWeight(overall, score(SCORECARD.moodMin, -1));
  const many = blendWeight(overall, score(300, -1));
  assert.ok(some < w0 && some > many, "a few votes move it a little, many move it further");
  // Shrunk: 10 effective votes move the mood's edge only 10 / (10 + 30) of the way from the overall edge
  // (+0.3R) to its own (-1R), then it is a weight the usual way (60 graded votes: 60 / (60 + 20) of it).
  assert.equal(some, Math.round((1 + (0.3 + (10 / 40) * (-1 - 0.3)) * (60 / 80)) * 100) / 100);
  // The usual floor and cap still hold.
  assert.equal(blendWeight(overall, score(5000, -5)), WEIGHT.min);
  assert.equal(blendWeight(score(5000, 5), score(5000, 5)), WEIGHT.max);
  // A book uses the mood's own weight where it has one, else the overall.
  const book = { at: "", overall: { dayLong: 1.2, week: 0.8 }, moods: { "down-wild": { dayLong: 0.7 } } };
  assert.deepEqual(weightsIn(book, "down-wild"), { dayLong: 0.7, week: 0.8 });
  assert.deepEqual(weightsIn(book, "up-calm"), { dayLong: 1.2, week: 0.8 });
  assert.deepEqual(weightsIn(book, null), { dayLong: 1.2, week: 0.8 });
});

let n = 0;
function idea(
  ledger: Ledger,
  opts: { recipeId?: string; symbol?: string; date: string; r: number; mood?: string },
): string {
  const id = `p${n++}`;
  const p: Proposal = {
    id,
    runId: "r",
    recipeId: opts.recipeId ?? "rec",
    agent: "rico",
    symbol: opts.symbol ?? `S${n}`,
    side: "long",
    basedOn: opts.date,
    entryLow: 10,
    entryHigh: 10.1,
    stop: 9,
    target1: 12,
    target2: 13,
    atr: 1,
    lastClose: 10,
    avgVolume: 2e6,
    score: 1,
    why: "",
  };
  ledger.addProposal(p, 10, "shadow");
  if (opts.mood) {
    const [trend, vol] = opts.mood.split("-") as [Mood["trend"], Mood["vol"]];
    ledger.saveMood(id, { date: opts.date, trend, vol, label: `${trend}-${vol}`, atrPct: 1, rank: 0.5 });
  }
  ledger.saveOutcome({
    proposalId: id,
    order: "worst",
    tradeDate: opts.date,
    status: opts.r > 0 ? "target1" : "stop",
    fill: 10,
    exit: 10 + opts.r,
    r: opts.r,
    pnl: opts.r * 10,
  });
  return id;
}

test("today's mood picks the seat's weight: a seat that votes wrong only in wild markets counts less there", () => {
  const ledger = new Ledger(":memory:");
  const votes = [];
  // 40 calm-market ideas where the seat's takes win; 40 wild ones where its takes lose.
  for (let i = 0; i < 80; i++) {
    const wild = i >= 40;
    const take = i % 2 === 0;
    const r = (take ? 1 : -1) * (wild ? -1 : 1) * (wild ? 0.5 : 1);
    const id = idea(ledger, {
      date: `2024-0${1 + (i % 6)}-1${i % 10}`,
      r,
      mood: wild ? "down-wild" : "up-calm",
    });
    votes.push({
      seat: "dayLong" as const,
      proposalId: id,
      vote: take ? ("take" as const) : ("pass" as const),
      conviction: 5,
      why: "",
    });
  }
  saveVotes(ledger, votes);
  const book = liveWeightBook(ledger, "2024-07-01");
  const overall = book.overall.dayLong ?? 1;
  assert.ok((weightsFor(ledger, "down-wild").dayLong ?? 1) < overall, "less say in a wild downtrend");
  assert.ok((weightsFor(ledger, "up-calm").dayLong ?? 1) > overall, "more in a calm uptrend");
  assert.equal(weightsFor(ledger, "caution-normal").dayLong, overall, "no votes in that mood: overall");
  // The weights in force change at most once a month.
  assert.match(adoptWeightsIfDue(ledger, "2024-07-01"), /updated today/);
  assert.match(adoptWeightsIfDue(ledger, "2024-07-08"), /same weights/);
  idea(ledger, { date: "2024-07-05", r: 2, mood: "up-calm" });
  saveVotes(ledger, [{ seat: "dayLong", proposalId: `p${n - 1}`, vote: "take", conviction: 5, why: "" }]);
  assert.match(adoptWeightsIfDue(ledger, "2024-07-08"), /would take over on 2024-07-29/);
  assert.match(adoptWeightsIfDue(ledger, "2024-07-29"), /updated today/);
  // Every member has a scorecard line, Ivan, Hank and Helm included.
  const lines = scorecardLines(ledger, [recipe("long")], "2024-07-29").join("\n");
  for (const who of [
    "Rico, day-trade longs",
    "Ivan, the case against",
    "Rico's long",
    "Hank, the trend dial",
    "Helm, the Captain",
  ])
    assert.ok(lines.includes(who), `scorecard for ${who}`);
  assert.match(lines, /by mood: uptrend, calm \d\.\d\d; downtrend, wild 0\.\d\d/);
  ledger.close();
});

test("Ivan's scorecard asks whether his objections came before losers, and waits for enough of them", () => {
  const ledger = new Ledger(":memory:");
  for (let i = 0; i < 20; i++) {
    const bad = idea(ledger, { date: "2024-03-01", r: i < 15 ? -1 : 1 });
    ledger.addVerdict({ proposalId: bad, by: "ivan", kind: "comment", reason: "caution: extended" });
    const fine = idea(ledger, { date: "2024-03-01", r: i < 15 ? 1 : -1 });
    ledger.addVerdict({ proposalId: fine, by: "ivan", kind: "comment", reason: "ok: nothing material" });
  }
  const line = scorecardLines(ledger, [], "2024-07-01").find((l) => l.includes("Ivan")) ?? "";
  assert.match(
    line,
    /objected to 20 graded alerts \(-0\.50R, 75% lost\), cleared 20 \(\+0\.50R, 25% lost\): his objections came before more losers/,
  );
  const few = new Ledger(":memory:");
  const one = idea(few, { date: "2024-03-01", r: -1 });
  few.addVerdict({ proposalId: one, by: "ivan", kind: "comment", reason: "veto: thin" });
  assert.match(
    scorecardLines(few, [], "2024-07-01").find((l) => l.includes("Ivan")) ?? "",
    /too few to say yet/,
  );
  ledger.close();
  few.close();
});

/** Trades for the gate: `n` a mood, drawn around `mean` with spread `sd`, dated across two years. */
function trades(mood: string, count: number, mean: number, sd: number, seed: number) {
  return Array.from({ length: count }, (_, i) => {
    const day = new Date(Date.UTC(2023, 0, 2) + Math.floor((i / count) * 700) * 86_400_000);
    // Evenly spread noise with mean 0 and spread `sd`, scrambled by the seed so moods differ.
    const z = (((i * 7919 + seed * 104729) % 101) / 50 - 1) * Math.sqrt(3);
    return { date: day.toISOString().slice(0, 10), r: mean + sd * z, mood };
  });
}

test("the mood gate refuses noise and holds back only a mood the lab proves loses, in both halves", () => {
  assert.equal(clusteredT([{ value: 1, cluster: "2024-01" }])?.t, null);
  // Noise: a flat mood with a scary-looking dip, and a losing mood with too few trades.
  const noise = [...trades("up-calm", 80, 0.05, 1, 1), ...trades("down-wild", 25, -0.6, 0.8, 2)];
  const cells = gateCells(noise);
  assert.ok(
    cells.every((c) => !c.holds),
    "nothing proven: nothing held back",
  );
  assert.ok(cells.find((c) => c.mood === "down-wild")?.n === 25, "too few trades, however bad");
  // A planted real loser: 60 trades losing about half an R in a wild downtrend, across both halves.
  const planted = [...trades("up-calm", 80, 0.1, 1, 3), ...trades("down-wild", 60, -0.5, 0.8, 4)];
  const held = gateCells(planted).filter((c) => c.holds);
  assert.deepEqual(
    held.map((c) => c.mood),
    ["down-wild"],
  );
  const h = held[0];
  assert.ok(
    h && (h.earlier.t ?? 0) <= (h.earlier.needT ?? -99) && (h.later.t ?? 0) <= (h.later.needT ?? -99),
  );
  assert.ok(
    (h.earlier.needT ?? 0) <= GATE.maxT && (h.later.needT ?? 0) <= GATE.maxT,
    "never weaker than t -2",
  );
  // Losing only in the early half (it stopped losing later): not held back.
  const early = trades("down-wild", 60, -0.5, 0.8, 5).map((t, i) => (i >= 30 ? { ...t, r: t.r + 0.6 } : t));
  assert.ok(!gateCells([...trades("up-calm", 60, 0, 1, 6), ...early]).some((c) => c.holds));
  // Never on an unknown mood.
  assert.ok(!gateCells(trades("unknown", 80, -1, 0.1, 7)).some((c) => c.holds));
});

test("a gate verdict takes effect at most once a month, and desk.json can switch it off", () => {
  const ledger = new Ledger(":memory:");
  const book = { r1: { "down-wild": "held back in a downtrend, wild market: proven" } };
  const lines = updateGate(ledger, book, "2024-07-01", new Map([["r1", "long"]]));
  assert.match(lines.join("\n"), /updated today[\s\S]*held back now: long in a downtrend, wild market/);
  assert.equal(heldBack(ledger, {}, "r1", "down-wild"), book.r1["down-wild"]);
  assert.equal(heldBack(ledger, {}, "r1", "up-calm"), null, "trades as usual in every other mood");
  assert.equal(heldBack(ledger, { moodGate: { enabled: false } }, "r1", "down-wild"), null);
  // Next week the evidence goes away: the release waits for the month too.
  assert.match(updateGate(ledger, {}, "2024-07-08").join("\n"), /would take effect on 2024-07-29/);
  assert.ok(heldBack(ledger, {}, "r1", "down-wild"), "still held until the monthly upgrade");
  updateGate(ledger, {}, "2024-07-29");
  assert.equal(heldBack(ledger, {}, "r1", "down-wild"), null);
  ledger.close();
});

test("the cadence allows one change per 28 days for each thing that changes", () => {
  const ledger = new Ledger(":memory:");
  assert.equal(UPGRADE_DAYS, 28);
  assert.ok(upgradeDue(ledger, "rico-long", "2024-07-01"), "never changed: due");
  markUpgrade(ledger, "rico-long", "2024-07-01");
  assert.equal(lastUpgrade(ledger, "rico-long"), "2024-07-01");
  assert.ok(!upgradeDue(ledger, "rico-long", "2024-07-28"));
  assert.equal(nextUpgrade(ledger, "rico-long", "2024-07-08"), "2024-07-29");
  assert.ok(upgradeDue(ledger, "rico-long", "2024-07-29"));
  assert.ok(upgradeDue(ledger, "rico-short", "2024-07-02"), "each family keeps its own clock");
  ledger.close();
});

test("pairs come from the same days only: same stock first, then the day's averages", () => {
  const chal = [
    { date: "2024-01-02", symbol: "A", r: 1, mood: "up-calm" },
    { date: "2024-01-02", symbol: "B", r: 0.5, mood: "up-calm" },
    { date: "2024-01-03", symbol: "C", r: 2, mood: "up-calm" },
    { date: "2024-01-04", symbol: "D", r: 3, mood: "up-calm" },
  ];
  const champ = [
    { date: "2024-01-02", symbol: "A", r: -1, mood: "up-calm" },
    { date: "2024-01-02", symbol: "Z", r: 0, mood: "up-calm" },
    { date: "2024-01-03", symbol: "Y", r: 1, mood: "up-calm" },
    { date: "2024-01-05", symbol: "D", r: -3, mood: "up-calm" },
  ];
  assert.deepEqual(pairTrades(chal, champ), [
    { date: "2024-01-02", diff: 2, mood: "up-calm" },
    { date: "2024-01-02", diff: 0.5, mood: "up-calm" },
    { date: "2024-01-03", diff: 1, mood: "up-calm" },
  ]);
  // Month-clustered t: identical pairs in one month are one cluster, so no t at all.
  assert.equal(clusteredT([1, 2, 3].map((v) => ({ value: v, cluster: "2024-01" })))?.t, null);
});

/** `count` pairs over `months` months, each `diff` plus noise. */
function pairs(
  count: number,
  months: number,
  diff: number,
  noise: number,
  mood = "up-calm",
  seed = 1,
): Pair[] {
  const rand = seeded(seed);
  return Array.from({ length: count }, (_, i) => ({
    date: `2024-${String(1 + (i % months)).padStart(2, "0")}-${String(2 + (i % 25)).padStart(2, "0")}`,
    diff: diff + (rand() - 0.5) * 2 * noise,
    mood,
  }));
}

test("the same-days bar: enough pairs, months, a clustered t of 2, and no mood where it does worse", () => {
  assert.match(pairedVerdict(pairs(PAIRED.minPairs - 1, 6, 0.5, 0.2)).why ?? "", /29 of 30 trades paired/);
  assert.match(pairedVerdict(pairs(40, 2, 0.5, 0.2)).why ?? "", /2 of the 6 months/);
  assert.match(
    pairedVerdict(pairs(40, 6, 0.02, 1)).why ?? "",
    /t .* \(needs 3\.4 with 6 months\)/,
    "noise does not promote",
  );
  const clear = pairedVerdict(pairs(40, 6, 0.4, 0.5));
  assert.ok(clear.ok && (clear.t ?? 0) >= clear.needT, `clear win: ${clear.why}`);
  // Better overall, but worse in wild downtrends with 15+ pairs there: refused.
  const mixed = [...pairs(60, 6, 0.5, 0.3), ...pairs(PAIRED.moodMin, 5, -0.2, 0.1, "down-wild", 2)];
  const v = pairedVerdict(mixed);
  assert.ok(!v.ok);
  assert.match(v.why ?? "", /worse in down-wild/);
});

const row = (o: Partial<LeagueRow> & Pick<LeagueRow, "recipeId" | "name" | "status">): LeagueRow => ({
  side: "long",
  holdout: { trades: 50, avgR: 0.1, dsr: 0.95, tooGood: null },
  mc: { medianAvgR: 0.1, positiveShare: 0.8, p10AvgR: 0 },
  forward: { graded: 40, avgR: 0.2, floor: 0.05 },
  ...o,
});

test("a challenger takes over only after beating the champion on the same days, once per 28 days a family", () => {
  const ledger = new Ledger(":memory:");
  const champR: Recipe = recipe("champ");
  const chalR: Recipe = recipe("chal", { stopAtr: 1.25 }, "challenger");
  const byId = new Map([
    [champR.id, champR],
    [chalR.id, chalR],
  ]);
  const champ = row({ recipeId: champR.id, name: champR.name, status: "champion" });
  const chal = row({ recipeId: chalR.id, name: chalR.name, status: "challenger" });
  const run = (today: string) => {
    const changes: LeagueChange[] = [];
    const status: Record<string, LeagueRow["status"]> = {};
    const lines = upgradeSide({
      ledger,
      status,
      champ: { ...champ },
      challengers: [{ ...chal }],
      ranked: [{ ...chal }],
      byId,
      log: (r, action, reason) => changes.push({ at: today, recipeId: r.id, name: r.name, action, reason }),
      today,
    });
    return { lines, changes, status };
  };
  // A few weeks in: not enough same-day pairs yet, reported, no change.
  for (let i = 0; i < 10; i++) {
    const date = `2024-01-${String(2 + i).padStart(2, "0")}`;
    idea(ledger, { recipeId: chalR.id, symbol: "A", date, r: 1, mood: "up-calm" });
    idea(ledger, { recipeId: champR.id, symbol: "A", date, r: 0, mood: "up-calm" });
  }
  // The champion trading alone on other days never counts.
  idea(ledger, { recipeId: champR.id, symbol: "B", date: "2024-01-20", r: -5, mood: "up-calm" });
  const early = run("2024-02-01");
  assert.equal(early.changes.length, 0);
  assert.match(early.lines.join("\n"), /SAME DAYS: chal vs champ: 10 trades paired/);
  assert.match(early.lines.join("\n"), /not the same-days comparison yet \(10 of 30/);
  // Months of same-day wins: it qualifies, but the family changed champion a week ago, so it waits.
  for (let i = 0; i < 40; i++) {
    const date = `2024-${String(2 + (i % 5)).padStart(2, "0")}-${String(2 + Math.floor(i / 5)).padStart(2, "0")}`;
    idea(ledger, { recipeId: chalR.id, symbol: "A", date, r: 0.6 + (i % 3) * 0.2, mood: "up-calm" });
    idea(ledger, { recipeId: champR.id, symbol: "A", date, r: (i % 2) * 0.3, mood: "up-calm" });
  }
  markUpgrade(ledger, "rico-long", "2024-06-24");
  const waiting = run("2024-07-01");
  assert.equal(waiting.changes.length, 0, "no change inside the 28 days");
  assert.match(
    waiting.lines.join("\n"),
    /clears the same-days bar this week; the next decision for this family is on 2024-07-22/,
  );
  const done = run("2024-07-22");
  assert.deepEqual(
    done.changes.map((c) => c.action),
    ["promoted", "demoted"],
  );
  assert.match(
    done.changes[0]?.reason ?? "",
    /beat it on the same days by \+0\.\d+R a trade over 50 paired trades/,
  );
  assert.equal(done.status[chalR.id], "champion");
  assert.equal(lastUpgrade(ledger, "rico-long"), "2024-07-22");
  ledger.close();
});

/** A normal draw from a seeded uniform one. */
const normal = (rand: () => number) =>
  Math.sqrt(-2 * Math.log(rand() + 1e-12)) * Math.cos(2 * Math.PI * rand());

test("one bad week can't hold a champion back in a mood: the gate counts months, not trades", () => {
  const rand = seeded(11);
  const ts: GateTrade[] = [];
  for (let i = 0; i < 200; i++)
    ts.push({
      date: `2024-${String(1 + (i % 12)).padStart(2, "0")}-10`,
      r: normal(rand) * 0.8 + 0.05,
      mood: "up-normal",
    });
  // 32 trades from one five-session selloff, all in a wild downtrend, losing about 0.65R each.
  for (let i = 0; i < 32; i++)
    ts.push({ date: `2026-03-0${2 + (i % 5)}`, r: -0.7 + normal(rand) * 0.4, mood: "down-wild" });
  const cell = gateCells(ts).find((c) => c.mood === "down-wild");
  assert.ok(cell && cell.n === 32 && cell.avgR < -0.5, "a bad week indeed");
  assert.equal(cell.holds, false, "one month is one cluster: nothing proven");
  assert.ok(cell.earlier.months < GATE.minHalfMonths);
});

test("a champion with no edge in any mood is almost never held back, even when moods come in episodes", () => {
  const rand = seeded(42);
  const moods = ["up", "caution", "down"].flatMap((t) => ["calm", "normal", "wild"].map((v) => `${t}-${v}`));
  const trials = 300;
  let gated = 0;
  for (let k = 0; k < trials; k++) {
    const ts: GateTrade[] = [];
    let mood = moods[0] as string;
    let episode = 0;
    for (let d = 0; d < 750; d++) {
      // A mood lasts about 20 sessions and carries its own luck; trades on one day share the market's move.
      if (rand() < 0.05) {
        mood = moods[Math.floor(rand() * 9)] as string;
        episode = normal(rand) * 0.3;
      }
      if (rand() >= 0.4) continue;
      const shock = normal(rand) * 0.6 + episode;
      const date = new Date(Date.UTC(2024, 0, 1) + d * 86_400_000 * 1.45).toISOString().slice(0, 10);
      for (let j = 0, n = 1 + Math.floor(rand() * 4); j < n; j++)
        ts.push({ date, r: shock + normal(rand) * 0.9, mood });
    }
    if (gateCells(ts).some((c) => c.holds)) gated++;
  }
  assert.ok(gated / trials <= 0.02, `${gated} of ${trials} edgeless champions held back somewhere`);
});

test("the gate's halves are the mood's own earlier and later months, and each must lose on its own", () => {
  const rand = seeded(3);
  const month = (m: number, mean: number): GateTrade[] =>
    Array.from({ length: 6 }, (_, j) => ({
      date: `2025-${String(m).padStart(2, "0")}-${String(3 + j * 4).padStart(2, "0")}`,
      r: mean + normal(rand) * 0.5,
      mood: "down-wild",
    }));
  // Plenty of ordinary trades earlier in the window, so the recipe's own middle date falls before the mood.
  const ordinary: GateTrade[] = Array.from({ length: 120 }, (_, i) => ({
    date: `202${3 + (i % 2)}-${String(1 + (i % 12)).padStart(2, "0")}-15`,
    r: normal(rand) * 0.8 + 0.05,
    mood: "up-calm",
  }));
  // A mood seen only late in the window: flat for six months, then losing hard for six.
  const lateLoser = [
    ...[1, 2, 3, 4, 5, 6].flatMap((m) => month(m, 0)),
    ...[7, 8, 9, 10, 11, 12].flatMap((m) => month(m, -0.8)),
  ];
  const cell = gateCells([...ordinary, ...lateLoser]).find((c) => c.mood === "down-wild");
  assert.ok(cell);
  assert.equal(cell.earlier.n + cell.later.n, cell.n, "every trade in exactly one half");
  assert.equal(cell.holds, false, "the earlier months didn't lose, so the later ones confirm nothing");
  const [a, b] = splitByMonth(lateLoser);
  const months = (ts: GateTrade[]) => new Set(ts.map((t) => t.date.slice(0, 7)));
  assert.ok(
    [...months(a)].every((m) => !months(b).has(m)),
    "no month in both halves",
  );
  assert.ok(a.length > 0 && b.length > 0 && Math.abs(a.length - b.length) <= 6);
  // Losing in both halves on their own: held back.
  const both = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12].flatMap((m) => month(m, -0.8));
  assert.equal(gateCells([...ordinary, ...both]).find((c) => c.mood === "down-wild")?.holds, true);
});

test("the champion's own forward ideas in a mood can overrule the lab: no hold where they don't lose", () => {
  const planted = [...trades("up-calm", 80, 0.1, 1, 3), ...trades("down-wild", 60, -0.5, 0.8, 4)];
  const fwd = (count: number, mean: number): GateTrade[] =>
    Array.from({ length: count }, (_, i) => ({
      date: `2025-0${1 + (i % 9)}-10`,
      r: mean + ((i % 3) - 1) * 0.3,
      mood: "down-wild",
    }));
  const held = (forward: GateTrade[]) => gateCells(planted, forward).find((c) => c.mood === "down-wild");
  assert.equal(held([])?.holds, true, "the lab alone proves it");
  assert.equal(held(fwd(GATE.minForward, 0.2))?.holds, false, "the live record there says otherwise");
  assert.equal(held(fwd(GATE.minForward, -0.3))?.holds, true, "the live record agrees");
  assert.equal(held(fwd(GATE.minForward - 1, 0.2))?.holds, true, "too few forward ideas to overrule it");
  assert.equal(held(fwd(GATE.minForward, 0.2))?.forward.n, GATE.minForward);
});

test("a week without the lab's market moods changes nothing: the holds and the monthly clock stand", () => {
  const ledger = new Ledger(":memory:");
  const book = { r1: { "down-wild": "held back in a downtrend, wild market: proven" } };
  updateGate(ledger, book, "2024-07-01");
  const lines = updateGate(ledger, null, "2024-08-05").join("\n");
  assert.match(lines, /not re-checked this week/);
  assert.match(lines, /held back now: r1 in a downtrend, wild market/);
  assert.equal(heldBack(ledger, {}, "r1", "down-wild"), book.r1["down-wild"], "still held");
  assert.equal(lastUpgrade(ledger, "mood-gate"), "2024-07-01", "the monthly change is not used up");
  // The league without SPY's bars has no verdict, rather than an empty one.
  const { gate } = runLeague({
    base: [recipe("long")],
    ledger,
    series: new Map(),
    regimeBars: null,
    config: { ...CONFIG, regime: { symbol: "SPY", days: 50 } },
    from: "2023-01-01",
    to: "2023-06-30",
  });
  assert.equal(gate, null);
  ledger.close();
});

test("the same-days t is read against Student's t with one less than its months, split across challengers", () => {
  assert.equal(PAIRED.minMonths, 6);
  assert.equal(tCritical(0.025, 10), 2.23);
  assert.ok(pairedNeedT(6) > 3.3, "six months: about 3.4, not 2");
  assert.ok(pairedNeedT(6, 2) > pairedNeedT(6), "two challengers tested at once: a higher bar each");
  assert.ok(pairedNeedT(60) >= PAIRED.minT && pairedNeedT(60) < 2.5);
  assert.match(pairedVerdict(pairs(30, 3, 0.5, 0.2)).why ?? "", /3 of the 6 months/);
  // An even challenger (no edge), three pairs a week for a year, decided once every four weeks.
  const rand = seeded(5);
  const trials = 400;
  let promoted = 0;
  for (let k = 0; k < trials; k++) {
    const ps: Pair[] = [];
    for (let w = 0; w < 52; w++) {
      const m = Math.floor(w / 4.33);
      for (let j = 0; j < 3; j++)
        ps.push({
          date: `2026-${String(1 + (m % 12)).padStart(2, "0")}-${String(1 + (w % 4) * 7).padStart(2, "0")}`,
          diff: normal(rand),
          mood: "unknown",
        });
      if ((w + 1) % 4 === 0 && pairedVerdict(ps).ok) {
        promoted++;
        break;
      }
    }
  }
  assert.ok(promoted / trials <= 0.04, `${promoted} of ${trials} even challengers promoted within a year`);
});

test("a family decides once per window: a challenger that fails a real look waits a month, even if it passes next week", () => {
  const ledger = new Ledger(":memory:");
  const champR: Recipe = recipe("champ2");
  const chalR: Recipe = recipe("chal2", { stopAtr: 1.5 }, "challenger");
  const byId = new Map([
    [champR.id, champR],
    [chalR.id, chalR],
  ]);
  const champ = row({ recipeId: champR.id, name: champR.name, status: "champion" });
  const chal = row({ recipeId: chalR.id, name: chalR.name, status: "challenger" });
  const run = (today: string) => {
    const changes: LeagueChange[] = [];
    const lines = upgradeSide({
      ledger,
      status: {},
      champ: { ...champ },
      challengers: [{ ...chal }],
      ranked: [{ ...chal }],
      byId,
      log: (r, action, reason) => changes.push({ at: today, recipeId: r.id, name: r.name, action, reason }),
      today,
    });
    return { lines: lines.join("\n"), changes };
  };
  // Six months of even pairs: enough to look, nothing to promote. The look uses up the window.
  for (let i = 0; i < 36; i++) {
    const date = `2024-${String(1 + (i % 6)).padStart(2, "0")}-${String(2 + Math.floor(i / 6)).padStart(2, "0")}`;
    idea(ledger, { recipeId: chalR.id, symbol: "A", date, r: (i % 2) - 0.5, mood: "up-calm" });
    idea(ledger, { recipeId: champR.id, symbol: "A", date, r: 0, mood: "up-calm" });
  }
  const first = run("2024-07-01");
  assert.equal(first.changes.length, 0);
  assert.equal(lastUpgrade(ledger, "rico-long:decision"), "2024-07-01");
  // A burst of same-day wins the following week clears the bar, but the decision waits for its day.
  for (let i = 0; i < 60; i++) {
    const date = `2024-0${1 + (i % 6)}-${String(10 + Math.floor(i / 6)).padStart(2, "0")}`;
    idea(ledger, { recipeId: chalR.id, symbol: "B", date, r: 1 + (i % 3) * 0.1, mood: "up-calm" });
    idea(ledger, { recipeId: champR.id, symbol: "B", date, r: 0, mood: "up-calm" });
  }
  const next = run("2024-07-08");
  assert.equal(next.changes.length, 0, "no promotion between decision days");
  assert.match(
    next.lines,
    /clears the same-days bar this week; the next decision for this family is on 2024-07-29/,
  );
  const decided = run("2024-07-29");
  assert.deepEqual(
    decided.changes.map((c) => c.action),
    ["promoted", "demoted"],
  );
  ledger.close();
});

test("one lonely pass can't swing a mood weight: both sides need votes, and the edge shrinks toward the overall", () => {
  const overall: VoteScore = {
    seat: "dayLong",
    take: { n: 40, avgR: 0.1 },
    pass: { n: 40, avgR: 0.1 },
    edge: 0,
  };
  const cell = (take: [number, number], pass: [number, number]): VoteScore => ({
    seat: "dayLong",
    take: { n: take[0], avgR: take[1] },
    pass: { n: pass[0], avgR: pass[1] },
    edge: take[1] - pass[1],
  });
  // Nine takes and one pass that lost 2.5R (or won 1.8R): the overall weight, not 1.68 or 0.5.
  assert.equal(blendWeight(overall, cell([9, 0.2], [1, -2.5])), voteWeight(overall));
  assert.equal(blendWeight(overall, cell([9, -0.3], [1, 1.8])), voteWeight(overall));
  assert.equal(effectiveVotes(cell([9, 0], [1, 0])), 3.6);
  assert.equal(effectiveVotes(cell([5, 0], [5, 0])), 10);
  // Five of each, worth 1R a trade there: the edge moves 10 / 40 of the way from 0, then 80 / 100 of that.
  assert.equal(blendWeight(overall, cell([5, 0.5], [5, -0.5])), 1.2);
});

test("a back-filled trade score's agreement check doesn't learn from the idea's own result", () => {
  const agreeWith = (ownR: number) => {
    const ledger = new Ledger(":memory:");
    const votes = [];
    for (let i = 0; i < 12; i++) {
      const id = idea(ledger, {
        date: `2024-03-${String(1 + i).padStart(2, "0")}`,
        r: i % 2 ? -1 : 1,
        mood: "down-wild",
      });
      votes.push({
        seat: "dayLong" as const,
        proposalId: id,
        vote: i % 2 ? ("pass" as const) : ("take" as const),
        conviction: 5,
        why: "",
      });
    }
    const own = idea(ledger, { date: "2024-03-20", r: ownR, mood: "down-wild" });
    votes.push({ seat: "dayLong" as const, proposalId: own, vote: "take" as const, conviction: 5, why: "" });
    saveVotes(ledger, votes);
    const p = ledger.proposal(own);
    assert.ok(p);
    preFor(ledger, CONFIG, p, null, null, true);
    const agree = ledger.scoreOf(own)?.factors.agree;
    ledger.close();
    return agree;
  };
  assert.equal(agreeWith(3), agreeWith(-3), "the idea's own win or loss doesn't move its own score");
});

test("the mood report counts a champion's intraday ideas as its own", () => {
  const ledger = new Ledger(":memory:");
  const champ = recipe("champ3");
  for (let i = 0; i < 10; i++)
    idea(ledger, { recipeId: champ.id, date: "2024-03-01", r: 1, mood: "up-calm" });
  for (let i = 0; i < 8; i++)
    idea(ledger, { recipeId: `${champ.id}${INTRADAY_SUFFIX}`, date: "2024-03-01", r: -1, mood: "up-calm" });
  const cell = moodReport(ledger, [champ]).strategies[0]?.cells.find((c) => c.mood === "up-calm");
  assert.equal(cell?.n, 18);
  ledger.close();
});
