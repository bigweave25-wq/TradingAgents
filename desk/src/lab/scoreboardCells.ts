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
 * - the unseen trades are all of the cell's forward trades; the "lock box" is the newer half of them by
 *   date, a half that shares no trade with the older one (the out-of-sample half);
 * - t and the bootstrap p cluster by month (trades in one month move together);
 * - random entries: the share of resamples in which the idea's gain over a random same-sector stock
 *   (the yardsticks, lab/benchmarks.ts) was zero or less, where 10+ ideas have a peer;
 * - the cross-test: the strategy's other cells (another asset class or mood, 15+ trades) that were
 *   positive in both halves;
 * - the correction counts every variant in the trial ledger plus every cell tested here.
 */
export const BOARD = {
  /** Trades a cell needs to be scored; under it the cell says "too few" (the mood report's minimum). */
  minCell: MOOD.minCell,
  bootstrapRuns: 1000,
  /** Ideas with a random peer needed before the random-entry share is worked out. */
  minPeerPairs: 10,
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
 * The share of month-block resamples whose mean is zero or less: a one-sided p for "the average is above
 * zero" that respects trades bunching by month. Null with fewer than two months. Seeded, and never 0.
 */
export function blockBootstrapP(
  items: readonly { value: number; month: string }[],
  runs: number = BOARD.bootstrapRuns,
  seed: number = BOARD.seed,
): number | null {
  const blocks = new Map<string, number[]>();
  for (const x of items) blocks.set(x.month, [...(blocks.get(x.month) ?? []), x.value]);
  const groups = [...blocks.values()];
  if (groups.length < 2) return null;
  const rand = seeded(seed);
  let atOrBelow = 0;
  for (let k = 0; k < runs; k++) {
    let sum = 0;
    let n = 0;
    for (let i = 0; i < groups.length; i++) {
      const block = groups[Math.floor(rand() * groups.length)] as number[];
      for (const v of block) sum += v;
      n += block.length;
    }
    if (sum / n <= 0) atOrBelow++;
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
  /** One-sided p that the average is above zero, from the month-clustered t. Null without a t. */
  p: number | null;
  bootstrapP: number | null;
  randomShare: number | null;
  costR: number | null;
  yearsPositive: number;
  yearsTested: number;
  /** The older and newer halves by date: the newer one is the out-of-sample half. */
  older: { n: number; avgR: number | null };
  newer: { n: number; avgR: number | null };
}

const avgOrNull = (xs: readonly number[]) => (xs.length ? mean(xs) : null);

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
  return {
    n,
    avgR: n ? r4(mean(rs)) : null,
    winRate: n ? r4(rs.filter((r) => r > 0).length / n) : null,
    cumR: r4(rs.reduce((a, b) => a + b, 0)),
    floor: n >= 2 ? bootstrapLowerMean(rs, 0.05) : null,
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
    costR: n ? mean(sorted.map((t) => t.costR)) : null,
    yearsPositive: [...years.values()].filter((v) => v > 0).length,
    yearsTested: years.size,
    older: { n: older.length, avgR: avgOrNull(older) },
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
  /** Bonferroni and false-discovery corrected p, where the cell was tested. */
  pBonferroni: number | null;
  qFdr: number | null;
  /** The deflated Sharpe ratio with every try counted: the chance the edge is above zero. */
  dsr: number | null;
}

const KNOWN_MOOD = (m: string) => m !== "unknown";

function inside(cell: { assetClass: string; mood: string }, c: AssetClass, m: string): boolean {
  return (cell.assetClass === ALL || cell.assetClass === c) && (cell.mood === ALL || cell.mood === m);
}

/**
 * Every cell for every strategy: the strategy's whole record, each asset class, and each asset class in
 * each mood. `variants` is the number of variants ever tried (variantsTried); the correction counts those
 * plus every cell tested here (a cell with BOARD.minCell trades or more).
 */
export function buildCells(trades: readonly BoardTrade[], variants: number): Cell[] {
  const byStrategy = new Map<string, BoardTrade[]>();
  for (const t of trades) byStrategy.set(t.strategy, [...(byStrategy.get(t.strategy) ?? []), t]);
  const cells: Cell[] = [];
  for (const [strategy, all] of [...byStrategy].sort(([a], [b]) => a.localeCompare(b))) {
    const make = (assetClass: Cell["assetClass"], mood: string, level: CellLevel, rows: BoardTrade[]) => {
      const stats = cellStats(rows);
      cells.push({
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
      });
    };
    make(ALL, ALL, "strategy", all);
    for (const c of ASSET_CLASSES) {
      const inClass = all.filter((t) => t.assetClass === c);
      if (!inClass.length) continue;
      make(c, ALL, "class", inClass);
      for (const m of new Set(inClass.map((t) => t.mood)))
        make(
          c,
          m,
          "mood",
          inClass.filter((t) => t.mood === m),
        );
    }
  }
  // Every cell tested here is one more try; the trial ledger's variants are the rest.
  const tested = cells.filter((c) => !c.tooFew && c.stats.p !== null);
  const tries = Math.max(1, variants + cells.filter((c) => !c.tooFew).length);
  // Benjamini-Hochberg over `tries` hypotheses, the ones not tested here counted at p = 1.
  const sorted = [...tested].sort((a, b) => (a.stats.p as number) - (b.stats.p as number));
  let running = 1;
  for (let i = sorted.length - 1; i >= 0; i--) {
    const c = sorted[i] as Cell;
    running = Math.min(running, ((c.stats.p as number) * tries) / (i + 1));
    c.qFdr = Math.min(1, running);
  }
  for (const c of cells) {
    if (c.stats.p !== null && !c.tooFew) c.pBonferroni = Math.min(1, c.stats.p * tries);
    if (!c.tooFew && c.stats.n >= 10) {
      const rs = trades
        .filter((t) => t.strategy === c.strategy && inside(c, t.assetClass, t.mood))
        .map((t) => t.r);
      c.dsr = deflatedSharpe(rs, tries)?.probability ?? null;
    }
  }
  // The cross-test: the strategy's other cells, leaf moods only, positive in both halves.
  const leaves = cells.filter((c) => c.level === "mood" && KNOWN_MOOD(c.mood) && !c.tooFew);
  for (const c of cells) {
    if (c.tooFew) continue;
    const sibs = leaves.filter(
      (l) => l.strategy === c.strategy && !inside(c, l.assetClass as AssetClass, l.mood),
    );
    const positive = sibs.filter((l) => (l.stats.older.avgR ?? 0) > 0 && (l.stats.newer.avgR ?? 0) > 0);
    const s = c.stats;
    c.input = {
      n: s.n,
      wfAvgR: s.avgR,
      tMonth: s.t,
      excessR: null,
      costR: s.costR,
      maxDDR: s.maxDDR,
      lockAvgR: s.newer.avgR,
      lockN: s.newer.n,
      lockExcessR: null,
      bootstrapP: s.bootstrapP,
      randomShare: s.randomShare,
      pBonferroni: c.pBonferroni,
      qFdr: c.qFdr,
      yearsPositive: s.yearsPositive,
      yearsTested: s.yearsTested,
      crossPositive: positive.length,
      crossSiblings: sibs.length,
      kind: "other",
    };
    c.score = scoreRow(c.input);
  }
  return cells;
}

/** The cells of a ledger's forward record. */
export function ledgerCells(ledger: Ledger, config: Pick<DeskConfig, "costs">): Cell[] {
  return buildCells(boardTrades(ledger, config), variantsTried(ledger));
}
