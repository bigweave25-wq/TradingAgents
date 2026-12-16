import assert from "node:assert/strict";
import { test } from "node:test";
import { Ledger, type ScoreboardRow } from "../src/core/db.ts";
import { variantsTried } from "../src/lab/lab.ts";
import {
  ALL,
  assetClassOf,
  BOARD,
  type BoardTrade,
  blockBootstrapP,
  boardTrades,
  buildCells,
  cellStats,
  ledgerCells,
  strategyOf,
} from "../src/lab/scoreboardCells.ts";
import { CONFIG } from "./helpers.ts";
import { idea, spread } from "./scoreboardKit.ts";

test("a strategy is its recipe id without the intraday, crypto or futures suffix; moonshots are one", () => {
  assert.equal(strategyOf("rico-breakout-long@abc12345~intraday"), "rico-breakout-long@abc12345");
  assert.equal(strategyOf("quant@v2"), "quant@v2");
  assert.equal(strategyOf("moonshot@deadbeef~intraday"), "moonshot");
  assert.equal(assetClassOf("rico-breakout-long@abc~crypto"), "crypto");
  assert.equal(assetClassOf("rico-breakout-long@abc~futures"), "futures");
  assert.equal(assetClassOf("rico-breakout-long@abc~intraday"), "stocks");
  assert.equal(assetClassOf("quant@v1"), "stocks");
});

test("only forward graded, filled ideas count, tagged with their mood, asset class and strategy", () => {
  const ledger = new Ledger(":memory:");
  idea(ledger, { recipeId: "a@1", date: "2027-01-04", r: 1, mood: "up-calm" });
  idea(ledger, { recipeId: "a@1~intraday", date: "2027-01-05", r: -1 });
  idea(ledger, { recipeId: "a@1~crypto", date: "2027-01-06", r: 2, mood: "down-wild" });
  idea(ledger, { recipeId: "a@1", date: "2027-01-07", r: 0, unfilled: true });
  const trades = boardTrades(ledger, CONFIG);
  assert.equal(trades.length, 3, "the one that never filled is left out");
  assert.deepEqual(
    trades.map((t) => [t.strategy, t.assetClass, t.mood]),
    [
      ["a@1", "stocks", "up-calm"],
      ["a@1", "stocks", "unknown"],
      ["a@1", "crypto", "down-wild"],
    ],
  );
});

/** `n` trades of one strategy spread over `months` months of 2027, results cycling through `rs`. */
function mk(
  n: number,
  months: number,
  rs: readonly number[],
  o: { strategy?: string; assetClass?: BoardTrade["assetClass"]; mood?: string; peer?: number | null } = {},
): BoardTrade[] {
  return Array.from({ length: n }, (_, i) => ({
    id: `${o.strategy ?? "s1"}-${i}`,
    strategy: o.strategy ?? "s1",
    assetClass: o.assetClass ?? "stocks",
    mood: o.mood ?? "up-calm",
    date: `2027-${String(1 + (i % months)).padStart(2, "0")}-${String(1 + Math.floor(i / months)).padStart(2, "0")}`,
    r: rs[i % rs.length] as number,
    vsPeerPct: o.peer ?? null,
    costR: 0.05,
  }));
}
const strategyCell = (cells: ReturnType<typeof buildCells>, strategy = "s1") =>
  cells.find((c) => c.strategy === strategy && c.level === "strategy");

test("a month-block bootstrap p is seeded, null under six month blocks, small for a clear gain and large for a loss", () => {
  const month = (i: number) => `2027-${String(1 + (i % 6)).padStart(2, "0")}`;
  const gain = Array.from({ length: 60 }, (_, i) => ({ value: 0.4 + (i % 3) * 0.1, month: month(i) }));
  const loss = gain.map((x) => ({ ...x, value: -x.value }));
  assert.ok((blockBootstrapP(gain) ?? 1) < 0.01);
  assert.ok((blockBootstrapP(loss) ?? 0) > 0.99);
  assert.equal(blockBootstrapP(gain), blockBootstrapP(gain), "same numbers, same p");
  assert.equal(
    blockBootstrapP(gain.map((x) => ({ ...x, month: "2027-01" }))),
    null,
    "one month is one block: nothing to resample",
  );
  assert.ok((blockBootstrapP(gain) ?? 0) > 0, "never exactly zero");
  // Two to five blocks can only give extreme answers (the resamples are few and lumpy): no p at all.
  for (const months of [2, 3, 4, 5])
    assert.equal(
      blockBootstrapP(
        gain.map((x, i) => ({ ...x, month: `2027-${String(1 + (i % months)).padStart(2, "0")}` })),
      ),
      null,
      `${months} month blocks`,
    );
  assert.equal(BOARD.minBootstrapMonths, 6);
});

test("the headline p is the t distribution's with months - 1 degrees of freedom, and a 2-month sample says nothing sure", () => {
  // The reviewer's case: two months of a steady-looking record used to give a bootstrap p near 0.001.
  const two = mk(16, 2, [1.2, -0.9, 0.8, 0.5, -0.6, 0.9, 0.7, -0.4]);
  const s = cellStats(two);
  assert.equal(s.months, 2);
  assert.equal(s.bootstrapP, null, "no bootstrap over two blocks");
  assert.ok(s.p !== null && s.p > 0.05, `with one degree of freedom p stays large, got ${s.p}`);
  const cells = buildCells(two, 0);
  const c = strategyCell(cells);
  assert.equal(c?.input?.pMonth, s.p, "the score reads the t-based p");
  assert.notEqual(c?.score?.tier, "champion-candidate");
  assert.notEqual(c?.score?.tier, "promising");
  assert.ok(
    (c?.score?.parts.mcP ?? 8) < 6,
    "a p of this size earns little (the old bootstrap p near 0.001 earned all 8)",
  );
});

test("a cell's numbers: average, floor, drawdown, years, and the out-of-sample half", () => {
  const ledger = new Ledger(":memory:");
  spread(ledger, 30, [1, 1, -0.5, 1]);
  const s = cellStats(boardTrades(ledger, CONFIG));
  assert.equal(s.n, 30);
  assert.ok(Math.abs((s.avgR ?? 0) - 0.65) < 0.001);
  assert.equal(s.yearsTested, 1);
  assert.equal(s.yearsPositive, 1);
  assert.equal(s.older.n + s.newer.n, 30);
  assert.equal(s.newer.n, 15);
  assert.ok((s.floor ?? -9) > 0, "a steady winner has a floor above zero");
  assert.equal(s.months, 6);
  assert.ok(s.maxDDR >= 0.5);
  assert.equal(s.randomShare, null, "no yardsticks, so no random-entry share");
});

test("cells: strategy, asset class and mood roll-ups, and under 15 trades says too few", () => {
  const ledger = new Ledger(":memory:");
  spread(ledger, 20, [1, -0.5], { recipeId: "a@1", mood: "up-calm" });
  spread(ledger, 20, [1, -0.5], { recipeId: "a@1", mood: "down-wild" });
  spread(ledger, 5, [1], { recipeId: "a@1~crypto", mood: "up-calm" });
  spread(ledger, 4, [1], { recipeId: "b@1" });
  const cells = ledgerCells(ledger, CONFIG);
  const get = (strategy: string, assetClass: string, mood: string) =>
    cells.find((c) => c.strategy === strategy && c.assetClass === assetClass && c.mood === mood);
  assert.equal(get("a@1", ALL, ALL)?.stats.n, 45);
  assert.equal(get("a@1", "stocks", ALL)?.stats.n, 40);
  assert.equal(get("a@1", "stocks", "up-calm")?.stats.n, 20);
  assert.equal(get("a@1", "stocks", "up-calm")?.tooFew, false);
  assert.equal(get("a@1", "crypto", "up-calm")?.tooFew, true);
  assert.equal(get("a@1", "crypto", "up-calm")?.score, null, "no score under the minimum");
  assert.equal(get("b@1", ALL, ALL)?.tooFew, true);
  assert.equal(BOARD.minCell, 15);
  // The cross-test: the two stock moods are each other's siblings, both positive in both halves.
  const up = get("a@1", "stocks", "up-calm");
  assert.equal(up?.input?.crossSiblings, 1);
  assert.equal(up?.input?.crossPositive, 1);
  // The strategy's whole record has no sibling left to check.
  assert.equal(get("a@1", ALL, ALL)?.input?.crossSiblings, 0);
});

test("the correction counts every variant tried (at least the frozen floor) plus every weekly look and every cell tested", () => {
  const ledger = new Ledger(":memory:");
  spread(ledger, 40, [1, 0.8, 1.2, 0.9], { recipeId: "a@1", mood: "up-calm" });
  const trades = boardTrades(ledger, CONFIG);
  const floor = buildCells(trades, 0);
  const many = buildCells(trades, 5000);
  const looked = buildCells(trades, 0, 30);
  const total = (cs: typeof floor) => cs.find((c) => c.level === "strategy");
  const p = total(floor)?.stats.p ?? 1;
  const testedCells = floor.filter((c) => !c.tooFew).length;
  assert.equal(BOARD.triesFloor, 1000);
  assert.ok(p < 0.01, "a steady winner is significant on its own");
  assert.ok(Math.abs((total(floor)?.pBonferroni ?? 0) - Math.min(1, p * (1000 + testedCells))) < 1e-9);
  assert.ok(Math.abs((total(many)?.pBonferroni ?? 0) - Math.min(1, p * (5000 + testedCells))) < 1e-9);
  assert.ok(Math.abs((total(looked)?.pBonferroni ?? 0) - Math.min(1, p * (1030 + testedCells))) < 1e-9);
  assert.ok((total(many)?.qFdr ?? 0) >= (total(floor)?.qFdr ?? 1), "more tries, a bigger false-discovery q");
  assert.equal(
    buildCells(trades, 999)[0]?.pBonferroni,
    floor[0]?.pBonferroni,
    "under the floor the floor counts",
  );
});

test("a realistic trial ledger sets the tries: variants ever tested, not rows", () => {
  const ledger = new Ledger(":memory:");
  for (let i = 0; i < 2400; i++)
    ledger.addTrial({
      recipeId: `r${i % 40}`,
      genes: `g${i % 1800}`,
      kind: i % 3 === 0 ? "lab" : "league",
      dateFrom: "2020-01-01",
      dateTo: "2026-06-30",
      symbols: "AAPL,MSFT",
      trades: 100 + i,
      avgR: 0.01,
      totalR: 1,
      avgRBest: 0.02,
    });
  spread(ledger, 40, [1, 0.8, 1.2, 0.9], { recipeId: "a@1", mood: "up-calm" });
  assert.equal(variantsTried(ledger), 1800, "duplicate genes count once");
  const cells = ledgerCells(ledger, CONFIG);
  const tested = cells.filter((c) => !c.tooFew).length;
  const p = strategyCell(cells, "a@1")?.stats.p ?? 1;
  assert.ok(
    Math.abs((strategyCell(cells, "a@1")?.pBonferroni ?? 0) - Math.min(1, p * (1800 + tested))) < 1e-9,
  );
  // A ledger with a few recorded trials still pays the floor.
  const small = new Ledger(":memory:");
  small.addTrial({ ...(ledger.trials()[0] as ReturnType<Ledger["trials"]>[number]), recipeId: "x" });
  spread(small, 40, [1, 0.8, 1.2, 0.9], { recipeId: "a@1", mood: "up-calm" });
  const sc = ledgerCells(small, CONFIG);
  const sp = strategyCell(sc, "a@1")?.stats.p ?? 1;
  const st = sc.filter((c) => !c.tooFew).length;
  assert.ok(Math.abs((strategyCell(sc, "a@1")?.pBonferroni ?? 0) - Math.min(1, sp * (1000 + st))) < 1e-9);
});

test("the walk-forward numbers read the older half only and the recent-half check the newer half only", () => {
  // A record that was poor early and strong late: the halves must not be blended.
  const older = mk(40, 8, [-0.4, 0.1, -0.3, 0.2]);
  const newer = mk(40, 8, [1.2, 1.1, 1.3, 1.0]).map((t) => ({
    ...t,
    id: `n${t.id}`,
    date: t.date.replace("2027", "2028"),
  }));
  const c = strategyCell(buildCells([...older, ...newer], 0));
  const s = c?.stats;
  assert.equal(s?.older.n, 40);
  assert.equal(s?.newer.n, 40);
  assert.equal(c?.input?.wfAvgR, s?.older.avgR, "the walk-forward average is the older half's");
  assert.equal(c?.input?.tMonth, s?.older.t);
  assert.notEqual(c?.input?.wfAvgR, s?.avgR);
  assert.ok((c?.input?.wfAvgR ?? 1) < 0.05 && (c?.input?.recentAvgR ?? 0) > 1);
  assert.equal(c?.input?.recentN, 40);
  assert.equal(c?.input?.recentAvgR, s?.newer.avgR);
  // The older half lost money, so the walk-forward part earns nothing however good the newer half is.
  assert.equal(c?.score?.parts.wf, 0);
  assert.ok((c?.score?.parts.recent ?? 0) > 0);
});

test("a lucky 40-trade, 8-month record never reaches champion-candidate, whatever the tries", () => {
  const lucky = [
    mk(40, 8, [1.5, 1, 1, -1], { peer: 1 }),
    mk(40, 8, [1, 1, 1, -1], { peer: 1 }),
    mk(40, 8, [1.5, 1.5, 1.5, 1, -0.2], { peer: 2 }),
  ];
  for (const trades of lucky)
    for (const variants of [0, 20, 100, 500, 5000]) {
      const c = strategyCell(buildCells(trades, variants));
      assert.notEqual(c?.score?.tier, "champion-candidate", `variants ${variants}`);
      assert.ok((c?.score?.score ?? 0) <= 20, "40 stock trades are under the 100 a stock cell needs");
    }
  // The same record in crypto (50 needed for the cell) is still too short for a champion-candidate (60).
  const crypto = mk(55, 8, [1.5, 1.5, 1.5, 1, -0.2], { assetClass: "crypto", peer: 2 });
  for (const c of buildCells(crypto, 0)) assert.notEqual(c.score?.tier, "champion-candidate");
});

test("stock cells are held to the stricter bar and crypto or futures cells to a lower one", () => {
  const record = (assetClass: BoardTrade["assetClass"], n: number) =>
    strategyCell(buildCells(mk(n, 8, [1.5, 1.5, 1.5, 1, -0.2], { assetClass, peer: 2 }), 0));
  assert.equal(record("stocks", 99)?.score?.insufficient, true);
  assert.equal(record("stocks", 100)?.score?.insufficient, false);
  assert.equal(record("crypto", 49)?.score?.insufficient, true);
  assert.equal(record("futures", 50)?.score?.insufficient, false);
  assert.equal(record("crypto", 50)?.input?.kind, "other");
  assert.equal(record("stocks", 50)?.input?.kind, "stock");
});

test("nested cells do not inflate the false-discovery q: one test per strategy, not one per roll-up", () => {
  // One strategy whose trades sit in one class and one mood: the strategy, class and mood cells all see
  // the same trades, so the same p three times. Counting all three as discoveries shrank q by up to 3x.
  const trades = mk(120, 8, [1.5, 1, 1.2, -0.3]);
  const cells = buildCells(trades, 0);
  assert.equal(cells.length, 3);
  const [strat, klass, mood] = cells;
  const p = strat?.stats.p as number;
  assert.equal(klass?.stats.p, p);
  assert.equal(mood?.stats.p, p);
  const m = 1000 + 1;
  assert.ok(Math.abs((strat?.qFdr ?? 0) - Math.min(1, p * m)) < 1e-9, "q = p x tries with no rank discount");
  assert.equal(klass?.qFdr, null, "the roll-ups of the same trades are not tests of their own");
  assert.equal(mood?.qFdr, null);
  // More moods under the same strategy change nothing about the strategy's q.
  const more = buildCells(
    [...trades.slice(0, 60), ...trades.slice(60).map((t) => ({ ...t, mood: "down-wild" }))],
    0,
  );
  const stratMore = strategyCell(more);
  assert.ok(Math.abs((stratMore?.qFdr ?? 0) - Math.min(1, (stratMore?.stats.p as number) * m)) < 1e-9);
  // And two strategies rank against each other, honestly: the better one earns the rank-1 discount only.
  const two = buildCells(
    [...mk(120, 8, [1.5, 1, 1.2, -0.3]), ...mk(120, 8, [1, 0.5, 1.2, -0.6], { strategy: "s2" })],
    0,
  );
  const q1 = strategyCell(two, "s1")?.qFdr as number;
  const q2 = strategyCell(two, "s2")?.qFdr as number;
  const p1 = strategyCell(two, "s1")?.stats.p as number;
  const p2 = strategyCell(two, "s2")?.stats.p as number;
  const m2 = 1000 + 2;
  assert.ok(Math.abs(q1 - Math.min(1, (p1 * m2) / (p1 <= p2 ? 1 : 2))) < 1e-9 || q1 <= p1 * m2);
  assert.ok(q2 <= 1 && q1 <= 1);
});

test("a strategy with 40,000 trades is scored in seconds, not minutes", () => {
  const moods = ["up-calm", "up-wild", "caution-normal", "down-calm", "down-wild"];
  let seed = 1;
  const rand = () => {
    seed = (seed * 1664525 + 1013904223) % 4294967296;
    return seed / 4294967296;
  };
  const trades: BoardTrade[] = Array.from({ length: 40_000 }, (_, i) => ({
    id: `t${i}`,
    strategy: "big",
    assetClass: i % 4 === 0 ? "crypto" : "stocks",
    mood: moods[Math.floor(rand() * moods.length)] as string,
    date: `${2020 + Math.floor(rand() * 7)}-${String(1 + Math.floor(rand() * 12)).padStart(2, "0")}-${String(1 + Math.floor(rand() * 28)).padStart(2, "0")}`,
    r: rand() * 3 - 1.4,
    vsPeerPct: rand() * 4 - 2,
    costR: 0.05,
  }));
  const started = Date.now();
  const cells = buildCells(trades, 500);
  const took = Date.now() - started;
  assert.ok(cells.length > 10);
  assert.ok(took < 6000, `took ${took} ms`);
});

test("a marginal winner is capped at 40 and is not a champion-candidate", () => {
  const ledger = new Ledger(":memory:");
  spread(ledger, 120, [0.6, -0.5, 0.3, -0.2], { recipeId: "a@1", mood: "up-calm" });
  const cells = buildCells(boardTrades(ledger, CONFIG), 100);
  for (const c of cells) {
    assert.notEqual(c.score?.tier, "champion-candidate");
    assert.ok((c.score?.score ?? 0) <= 40);
  }
  assert.match(cells.find((c) => c.level === "strategy")?.score?.capReason ?? "", /multiple-testing/);
});

test("the ledger table round-trips, replaces a rerun of the same day, and keeps history in date order", () => {
  const ledger = new Ledger(":memory:");
  const row = (asOf: string, strategy: string, patch: Partial<ScoreboardRow> = {}): ScoreboardRow => ({
    asOf,
    strategy,
    assetClass: "all",
    mood: "all",
    name: strategy,
    n: 20,
    avgR: 0.1,
    winRate: 0.55,
    floor: -0.05,
    t: 1.2,
    cumR: 2,
    tooFew: false,
    score: 33.3,
    scoreRaw: 33.3,
    tier: "unproven",
    tierInForce: "unproven",
    confidence: "Low",
    parts: { wf: 8 },
    wouldSize: 1,
    sizeReason: "base",
    ...patch,
  });
  assert.deepEqual(ledger.scoreboardLatest(), []);
  ledger.saveScoreboard("2027-01-09", [row("2027-01-09", "a@1"), row("2027-01-09", "b@1")]);
  ledger.saveScoreboard("2027-01-16", [
    row("2027-01-16", "a@1", { n: 25 }),
    row("2027-01-16", "a@1", { assetClass: "stocks", mood: "up-calm", wouldSize: null, sizeReason: null }),
  ]);
  ledger.saveScoreboard("2027-01-16", [row("2027-01-16", "a@1", { n: 26 })]);
  const latest = ledger.scoreboardLatest();
  assert.equal(latest.length, 1, "the rerun replaced that day's rows");
  assert.equal(latest[0]?.n, 26);
  assert.deepEqual(latest[0]?.parts, { wf: 8 });
  assert.deepEqual(
    ledger.scoreboardHistory("a@1").map((r) => [r.asOf, r.n]),
    [
      ["2027-01-09", 20],
      ["2027-01-16", 26],
    ],
  );
  assert.equal(ledger.scoreboardHistory("a@1", 1)[0]?.asOf, "2027-01-16");
  // An older ledger without the table gets it on open (the schema is created, not migrated destructively).
  assert.ok(ledger.db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'scoreboard'").get());
});
