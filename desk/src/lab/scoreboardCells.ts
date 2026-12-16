import { CRYPTO_SUFFIX, FUTURES_SUFFIX, MOONSHOT_NAME } from "../core/buckets.ts";
import type { GradedRow, Ledger } from "../core/db.ts";
import type { DeskConfig } from "../core/types.ts";
import { commissionDollars } from "../engine/grade.ts";
import { MOOD } from "../risk/mood.ts";
import { benchmarks } from "./benchmarks.ts";
import { variantsTried } from "./lab.ts";
import { clusteredT, tUpperTail } from "./paired.ts";
import { type ScoreInput, type ScoreOutput, scoreRow } from "./scoreboard.ts";
import { bootstrapLowerMean, deflatedSharpe, drawdownR, seeded } from "./stats.ts";

/**
 * The scoreboard's evidence, from the desk's own record: every forward graded idea (alerted or shadow,
 * worst case, filled) in a cell of strategy x asset class x market mood, and nothing else. No research
 * file and no outside number goes in; the lab's replay results enter only as the league's own hold-out
 * rows (lab/scoreboardRound.ts reads them from the league table). A cell under BOARD.minCell trades says
 * "too few", like the mood report.
 *
 * How a cell's trades become the score's row of numbers (lab/scoreboard.ts):
 * - the record is cut in two by date: the OLDER half feeds the walk-forward part and the NEWER ("recent")
 *   half feeds the recent-half check, so the two share no trade. This is a stability check, not a held-out
 *   lock box: the desk saw both halves while they happened and nothing was kept sealed;
 * - the headline p is the month-clustered t's p with months - 1 degrees of freedom (Student's t). The
 *   month-block bootstrap is shown beside it and scores nothing, and says nothing under
 *   BOARD.minBootstrapMonths months (resampling two or three blocks can only give extreme answers);
 * - random entries: the share of resamples in which the idea's gain over a random same-sector stock
 *   (the yardsticks, lab/benchmarks.ts) was zero or less. Only alerted ideas get a random peer, so this
 *   covers that subset (`randomN` ideas), not every trade in the cell, and needs 10+ ideas with a peer;
 * - the cross-test: the strategy's other cells (another asset class or mood, 15+ trades) that were
 *   positive in both halves;
 * - the correction counts every variant in the trial ledger (never fewer than BOARD.triesFloor, for the
 *   research search that left no trial rows), every weekly look so far, and every cell tested here.
 *   Bonferroni uses all of them (it holds under any dependence); the false-discovery q uses one test per
 *   strategy only, because the class and mood cells re-use the strategy's own trades.
 */
export const BOARD = {
  /** Trades a cell needs to be scored; under it the cell says "too few" (the mood report's minimum). */
  minCell: MOOD.minCell,
  bootstrapRuns: 1000,
  /** Month blocks needed before the block bootstrap returns anything. */
  minBootstrapMonths: 6,
  /** Ideas with a random peer needed before the random-entry share is worked out. */
  minPeerPairs: 10,
  /** The unrecorded research search, as a floor on the number of variants tried. Frozen. */
  triesFloor: 1000,
  seed: 11,
} as const;

export type AssetClass = "stocks" | "crypto" | "futures";
export const ASSET_CLASSES: readonly AssetClass[] = ["stocks", "crypto", "futures"];
export const ALL = "all";

/** The strategy an idea belongs to: its recipe id, without the intraday, crypto or futures suffix. */
export function strategyOf(recipeId: string): string {
  const id = recipeId.split("~")[0] as string;
  return id.startsWith(`${MOONSHOT_NAME}@`) ? MOONSHOT_NAME : id;
}

/** Crypto and futures stand-ins keep their own record; every other idea is a stock idea. */
export function assetClassOf(recipeId: string): AssetClass {
  if (recipeId.endsWith(CRYPTO_SUFFIX)) return "crypto";
  if (recipeId.endsWith(FUTURES_SUFFIX)) return "futures";
  return "stocks";
}

export interface BoardTrade {
  id: string;
  strategy: string;
  assetClass: AssetClass;
  mood: string;
  date: string;
  r: number;
  /** The idea's gain minus a random same-sector peer's, in percent, where the yardsticks made one. */
  vsPeerPct: number | null;
  /** What one more round trip of costs would take, in R. */
  costR: number;
}

const mean = (xs: readonly number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
const r4 = (x: number) => Math.round(x * 1e4) / 1e4;

/** One more round trip of slippage and commission on this idea, in R of its planned risk. */
function extraCostR(g: GradedRow, costs: DeskConfig["costs"]): number {
  const p = g.proposal;
  const risk = p.side === "long" ? p.entryHigh - p.stop : p.stop - p.entryLow;
  if (!(risk > 0) || !(p.shares > 0)) return 0;
  const entry = (p.entryLow + p.entryHigh) / 2;
  const dollars = 2 * (costs.slippageBps / 1e4) * entry * p.shares + commissionDollars(p.shares, costs);
  return dollars / (p.shares * risk);
}

/** Every forward graded, filled idea as a scoreboard trade, oldest first. */
export function boardTrades(ledger: Ledger, config: Pick<DeskConfig, "costs">): BoardTrade[] {
  const moods = ledger.moods();
  const bench = new Map(benchmarks(ledger).map((b) => [b.proposalId, b]));
  return ledger
    .graded()
    .filter((g) => g.worst.fill !== null)
    .map((g) => {
      const b = bench.get(g.proposal.id);
      return {
        id: g.proposal.id,
        strategy: strategyOf(g.proposal.recipeId),
        assetClass: assetClassOf(g.proposal.recipeId),
        mood: moods.get(g.proposal.id)?.label ?? "unknown",
        date: g.worst.tradeDate,
        r: g.worst.r,
        vsPeerPct: b?.peer ? b.ideaPct - b.peer.pct : null,
        costR: extraCostR(g, config.costs),
      };
    })
    .sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id));
}

/**
 * The share of month-block resamples whose mean is zero or less. It respects trades bunching by month, but
 * with few blocks it is far too sure of itself, so it says nothing (null) under BOARD.minBootstrapMonths
 * month blocks. Seeded, and never 0. Display only: the score reads the t-based p.
 */
export function blockBootstrapP(
  items: readonly { value: number; month: string }[],
  runs: number = BOARD.bootstrapRuns,
  seed: number = BOARD.seed,
): number | null {
  const blocks = new Map<string, number[]>();
  for (const x of items) {
    const block = blocks.get(x.month);
    if (block) block.push(x.value);
    else blocks.set(x.month, [x.value]);
  }
  if (blocks.size < BOARD.minBootstrapMonths) return null;
  // A block's total is all a resample needs of it: the mean is at or below zero exactly when the sum is.
  const sums = [...blocks.values()].map((b) => b.reduce((a, v) => a + v, 0));
  const rand = seeded(seed);
  let atOrBelow = 0;
  for (let k = 0; k < runs; k++) {
    let sum = 0;
    for (let i = 0; i < sums.length; i++) sum += sums[Math.floor(rand() * sums.length)] as number;
    if (sum <= 0) atOrBelow++;
  }
  return (atOrBelow + 1) / (runs + 1);
}

export interface CellStats {
  n: number;
  avgR: number | null;
  winRate: number | null;
  cumR: number;
  /** A cautious floor for the average: the 5th percentile of resampled averages. */
  floor: number | null;
  t: number | null;
  /** Months with trades. */
  months: number;
  maxDDR: number;
  /** One-sided p that the average is above zero: the month-clustered t, Student's t with months - 1 df. */
  p: number | null;
  /** The month-block bootstrap of the same question, shown only; null under BOARD.minBootstrapMonths months. */
  bootstrapP: number | null;
  randomShare: number | null;
  /** Ideas with a random same-sector peer (alerted ideas only): the population randomShare covers. */
  randomN: number;
  costR: number | null;
  yearsPositive: number;
  yearsTested: number;
  /** The older and newer ("recent") halves by date. They share no trade; the older feeds the walk-forward part. */
  older: { n: number; avgR: number | null; t: number | null };
  newer: { n: number; avgR: number | null };
}

const avgOrNull = (xs: readonly number[]) => (xs.length ? mean(xs) : null);

/** A cell's numbers. Floors on resample counts keep a very large cell fast; small cells use the full 2000. */
export function cellStats(trades: readonly BoardTrade[]): CellStats {
  const sorted = [...trades].sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id));
  const rs = sorted.map((t) => t.r);
  const n = rs.length;
  const items = sorted.map((t) => ({ value: t.r, cluster: t.date.slice(0, 7) }));
  const ct = n ? clusteredT(items) : null;
  const p = ct?.t == null ? null : tUpperTail(ct.t, Math.max(1, ct.clusters - 1));
  const peers = sorted.filter((t) => t.vsPeerPct !== null);
  const years = new Map<string, number>();
  for (const t of sorted) years.set(t.date.slice(0, 4), (years.get(t.date.slice(0, 4)) ?? 0) + t.r);
  const cut = Math.floor(n / 2);
  const older = rs.slice(0, cut);
  const newer = rs.slice(cut);
  const olderT = cut >= 2 ? (clusteredT(items.slice(0, cut))?.t ?? null) : null;
  return {
    n,
    avgR: n ? r4(mean(rs)) : null,
    winRate: n ? r4(rs.filter((r) => r > 0).length / n) : null,
    cumR: r4(rs.reduce((a, b) => a + b, 0)),
    floor: n >= 2 ? bootstrapLowerMean(rs, 0.05, Math.max(200, Math.min(2000, Math.floor(4e6 / n)))) : null,
    t: ct?.t ?? null,
    months: ct?.clusters ?? 0,
    maxDDR: drawdownR(rs),
    p,
    bootstrapP: blockBootstrapP(items.map((x) => ({ value: x.value, month: x.cluster }))),
    randomShare:
      peers.length >= BOARD.minPeerPairs
        ? blockBootstrapP(
            peers.map((t) => ({ value: t.vsPeerPct as number, month: t.date.slice(0, 7) })),
            BOARD.bootstrapRuns,
            BOARD.seed + 1,
          )
        : null,
    randomN: peers.length,
    costR: n ? mean(sorted.map((t) => t.costR)) : null,
    yearsPositive: [...years.values()].filter((v) => v > 0).length,
    yearsTested: years.size,
    older: { n: older.length, avgR: avgOrNull(older), t: olderT },
    newer: { n: newer.length, avgR: avgOrNull(newer) },
  };
}

export type CellLevel = "strategy" | "class" | "mood";

export interface Cell {
  strategy: string;
  assetClass: AssetClass | typeof ALL;
  mood: string;
  level: CellLevel;
  stats: CellStats;
  /** Under BOARD.minCell trades: no score is shown. */
  tooFew: boolean;
  input: ScoreInput | null;
  score: ScoreOutput | null;
  /** Bonferroni corrected p (every try and every cell tested here counted), where the cell was tested. */
  pBonferroni: number | null;
  /** False-discovery q, over one test per strategy only: null on the class and mood cells (nested). */
  qFdr: number | null;
  /** The deflated Sharpe ratio with every try counted: the chance the edge is above zero. */
  dsr: number | null;
}

const KNOWN_MOOD = (m: string) => m !== "unknown";

function inside(cell: { assetClass: string; mood: string }, c: AssetClass, m: string): boolean {
  return (cell.assetClass === ALL || cell.assetClass === c) && (cell.mood === ALL || cell.mood === m);
}

/** A cell of crypto and futures stand-ins only has the lower bar; any stock trade in it brings the stock bar. */
const kindOf = (rows: readonly BoardTrade[]): ScoreInput["kind"] =>
  rows.every((t) => t.assetClass !== "stocks") ? "other" : "stock";

/**
 * Every cell for every strategy: the strategy's whole record, each asset class, and each asset class in
 * each mood. `variants` is the number of variants ever tried (variantsTried); the correction counts at
 * least BOARD.triesFloor of them, plus `looks` (weekly looks at the record so far) and every cell tested
 * here (a cell with BOARD.minCell trades or more).
 */
export function buildCells(trades: readonly BoardTrade[], variants: number, looks = 0): Cell[] {
  const byStrategy = new Map<string, BoardTrade[]>();
  for (const t of trades) {
    const rows = byStrategy.get(t.strategy);
    if (rows) rows.push(t);
    else byStrategy.set(t.strategy, [t]);
  }
  const cells: Cell[] = [];
  const rowsOf = new Map<Cell, BoardTrade[]>();
  for (const [strategy, all] of [...byStrategy].sort(([a], [b]) => a.localeCompare(b))) {
    const make = (assetClass: Cell["assetClass"], mood: string, level: CellLevel, rows: BoardTrade[]) => {
      const stats = cellStats(rows);
      const cell: Cell = {
        strategy,
        assetClass,
        mood,
        level,
        stats,
        tooFew: stats.n < BOARD.minCell,
        input: null,
        score: null,
        pBonferroni: null,
        qFdr: null,
        dsr: null,
      };
      cells.push(cell);
      rowsOf.set(cell, rows);
    };
    make(ALL, ALL, "strategy", all);
    const byClass = new Map<AssetClass, BoardTrade[]>();
    for (const t of all) {
      const rows = byClass.get(t.assetClass);
      if (rows) rows.push(t);
      else byClass.set(t.assetClass, [t]);
    }
    for (const c of ASSET_CLASSES) {
      const inClass = byClass.get(c);
      if (!inClass?.length) continue;
      make(c, ALL, "class", inClass);
      const byMood = new Map<string, BoardTrade[]>();
      for (const t of inClass) {
        const rows = byMood.get(t.mood);
        if (rows) rows.push(t);
        else byMood.set(t.mood, [t]);
      }
      for (const [m, rows] of byMood) make(c, m, "mood", rows);
    }
  }
  // Every try counts: the trial ledger's variants (at least the frozen floor, for the research search that
  // left no rows), every weekly look so far, and every cell tested here.
  const tries = Math.max(variants, BOARD.triesFloor) + looks;
  const testedCells = cells.filter((c) => !c.tooFew);
  const bonferroniOver = tries + testedCells.length;
  // Benjamini-Hochberg over one test per strategy: the class and mood cells re-use the strategy's own
  // trades, so ranking them beside it would count one result several times and shrink every q.
  const strategyCells = testedCells.filter((c) => c.level === "strategy" && c.stats.p !== null);
  const fdrOver = tries + strategyCells.length;
  const byP = [...strategyCells].sort((a, b) => (a.stats.p as number) - (b.stats.p as number));
  let running = 1;
  for (let i = byP.length - 1; i >= 0; i--) {
    const c = byP[i] as Cell;
    running = Math.min(running, ((c.stats.p as number) * fdrOver) / (i + 1));
    c.qFdr = Math.min(1, running);
  }
  for (const c of cells) {
    if (c.stats.p !== null && !c.tooFew) c.pBonferroni = Math.min(1, c.stats.p * bonferroniOver);
    if (!c.tooFew && c.stats.n >= 10) {
      const rs = (rowsOf.get(c) as BoardTrade[])
        .slice()
        .sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id))
        .map((t) => t.r);
      c.dsr = deflatedSharpe(rs, bonferroniOver)?.probability ?? null;
    }
  }
  // The cross-test: the strategy's other cells, leaf moods only, positive in both halves.
  const leavesBy = new Map<string, Cell[]>();
  for (const c of cells)
    if (c.level === "mood" && KNOWN_MOOD(c.mood) && !c.tooFew) {
      const list = leavesBy.get(c.strategy);
      if (list) list.push(c);
      else leavesBy.set(c.strategy, [c]);
    }
  for (const c of cells) {
    if (c.tooFew) continue;
    const sibs = (leavesBy.get(c.strategy) ?? []).filter(
      (l) => !inside(c, l.assetClass as AssetClass, l.mood),
    );
    const positive = sibs.filter((l) => (l.stats.older.avgR ?? 0) > 0 && (l.stats.newer.avgR ?? 0) > 0);
    const s = c.stats;
    c.input = {
      n: s.n,
      months: s.months,
      wfAvgR: s.older.avgR,
      tMonth: s.older.t,
      avgR: s.avgR,
      costR: s.costR,
      maxDDR: s.maxDDR,
      recentAvgR: s.newer.avgR,
      recentN: s.newer.n,
      pMonth: s.p,
      randomShare: s.randomShare,
      pBonferroni: c.pBonferroni,
      qFdr: c.qFdr,
      yearsPositive: s.yearsPositive,
      yearsTested: s.yearsTested,
      crossPositive: positive.length,
      crossSiblings: sibs.length,
      kind: kindOf(rowsOf.get(c) as BoardTrade[]),
    };
    c.score = scoreRow(c.input);
  }
  return cells;
}

/** The cells of a ledger's forward record. */
export function ledgerCells(ledger: Ledger, config: Pick<DeskConfig, "costs">, looks = 0): Cell[] {
  return buildCells(boardTrades(ledger, config), variantsTried(ledger), looks);
}
