import assert from "node:assert/strict";
import { test } from "node:test";
import { Ledger, type ScoreboardRow } from "../src/core/db.ts";
import type { Proposal } from "../src/core/types.ts";
import {
  ALL,
  assetClassOf,
  BOARD,
  blockBootstrapP,
  boardTrades,
  buildCells,
  cellStats,
  ledgerCells,
  strategyOf,
} from "../src/lab/scoreboardCells.ts";
import type { Mood } from "../src/risk/mood.ts";
import { CONFIG } from "./helpers.ts";

let n = 0;
function idea(
  ledger: Ledger,
  o: { recipeId?: string; date: string; r: number; mood?: string; unfilled?: boolean },
): string {
  const id = `sb${n++}`;
  const p: Proposal = {
    id,
    runId: "r",
    recipeId: o.recipeId ?? "rec@1",
    agent: "rico",
    symbol: `S${n}`,
    side: "long",
    basedOn: o.date,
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
  if (o.mood) {
    const [trend, vol] = o.mood.split("-") as [Mood["trend"], Mood["vol"]];
    ledger.saveMood(id, { date: o.date, trend, vol, label: `${trend}-${vol}`, atrPct: 1, rank: 0.5 });
  }
  ledger.saveOutcome({
    proposalId: id,
    order: "worst",
    tradeDate: o.date,
    status: o.unfilled ? "no_fill" : o.r > 0 ? "target1" : "stop",
    fill: o.unfilled ? null : 10,
    exit: o.unfilled ? null : 10 + o.r,
    r: o.r,
    pnl: o.r * 10,
  });
  return id;
}

/** `count` ideas spread over months of 2027, results cycling through `rs`. */
function spread(
  ledger: Ledger,
  count: number,
  rs: readonly number[],
  o: { recipeId?: string; mood?: string } = {},
): void {
  for (let i = 0; i < count; i++) {
    const month = String(1 + (i % 6)).padStart(2, "0");
    const day = String(1 + Math.floor(i / 6)).padStart(2, "0");
    idea(ledger, { ...o, date: `2027-${month}-${day}`, r: rs[i % rs.length] as number });
  }
}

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

test("a month-block bootstrap p is seeded, null under two months, small for a clear gain and large for a loss", () => {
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

test("the correction counts every variant tried plus every cell tested", () => {
  const ledger = new Ledger(":memory:");
  spread(ledger, 40, [1, 0.8, 1.2, 0.9], { recipeId: "a@1", mood: "up-calm" });
  const few = buildCells(boardTrades(ledger, CONFIG), 0);
  const many = buildCells(boardTrades(ledger, CONFIG), 500);
  const total = (cs: typeof few) => cs.find((c) => c.level === "strategy");
  const p = total(few)?.stats.p ?? 1;
  const testedCells = few.filter((c) => !c.tooFew).length;
  assert.ok(p < 0.01, "a steady winner is significant on its own");
  assert.ok(Math.abs((total(few)?.pBonferroni ?? 0) - Math.min(1, p * testedCells)) < 1e-9);
  assert.ok(Math.abs((total(many)?.pBonferroni ?? 0) - Math.min(1, p * (500 + testedCells))) < 1e-9);
  assert.ok(
    (total(many)?.pBonferroni ?? 0) >= (total(few)?.pBonferroni ?? 0),
    "more tries, a bigger correction",
  );
  assert.ok((total(many)?.qFdr ?? 0) >= (total(few)?.qFdr ?? 1), "and a bigger false-discovery q");
});

test("a marginal winner is capped at 40 and is not a champion-candidate", () => {
  const ledger = new Ledger(":memory:");
  spread(ledger, 40, [0.6, -0.5, 0.3, -0.2], { recipeId: "a@1", mood: "up-calm" });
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
