import assert from "node:assert/strict";
import { test } from "node:test";
import { Ledger } from "../src/core/db.ts";
import type { Proposal, Recipe } from "../src/core/types.ts";
import { lastUpgrade, markUpgrade, nextUpgrade, UPGRADE_DAYS, upgradeDue } from "../src/flow/cadence.ts";
import { saveVotes, type VoteScore, voteWeight, WEIGHT } from "../src/flow/debate.ts";
import {
  adoptWeightsIfDue,
  blendWeight,
  liveWeightBook,
  SCORECARD,
  scorecardLines,
  weightsFor,
  weightsIn,
} from "../src/flow/scorecards.ts";
import { type LeagueChange, type LeagueRow, upgradeSide } from "../src/lab/league.ts";
import { GATE, gateCells, heldBack, tStat, updateGate } from "../src/lab/moodGate.ts";
import { clusteredT, PAIRED, type Pair, pairedVerdict, pairTrades } from "../src/lab/paired.ts";
import { seeded } from "../src/lab/stats.ts";
import type { Mood } from "../src/risk/mood.ts";
import { recipe } from "./helpers.ts";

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
  // Shrunk: 10 votes move it only 10 / (10 + 30) of the way to what they alone were worth.
  assert.equal(some, Math.round((w0 + (10 / 40) * (0 - w0)) * 100) / 100);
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
  assert.equal(tStat([1]), null);
  assert.ok(Math.abs((tStat([1, -1, 1, -1]) ?? 1) - 0) < 1e-9);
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
  assert.ok((held[0]?.t ?? 0) <= GATE.maxT && (held[0]?.oos.t ?? 0) <= GATE.maxT);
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
  assert.match(pairedVerdict(pairs(40, 2, 0.5, 0.2)).why ?? "", /2 of the 3 months/);
  assert.match(pairedVerdict(pairs(40, 6, 0.02, 1)).why ?? "", /t .* \(needs 2\)/, "noise does not promote");
  const clear = pairedVerdict(pairs(40, 6, 0.4, 0.5));
  assert.ok(clear.ok && (clear.t ?? 0) >= PAIRED.minT, `clear win: ${clear.why}`);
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
    const date = `2024-${String(2 + (i % 4)).padStart(2, "0")}-${String(2 + Math.floor(i / 4)).padStart(2, "0")}`;
    idea(ledger, { recipeId: chalR.id, symbol: "A", date, r: 0.6 + (i % 3) * 0.2, mood: "up-calm" });
    idea(ledger, { recipeId: champR.id, symbol: "A", date, r: (i % 2) * 0.3, mood: "up-calm" });
  }
  markUpgrade(ledger, "rico-long", "2024-06-24");
  const waiting = run("2024-07-01");
  assert.equal(waiting.changes.length, 0, "no change inside the 28 days");
  assert.match(waiting.lines.join("\n"), /qualifies to replace champ; would promote on 2024-07-22/);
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
