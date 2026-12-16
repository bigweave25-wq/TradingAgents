import type { Ledger } from "../core/db.ts";
import type { Bar, DeskConfig, Proposal, Recipe } from "../core/types.ts";
import type { Costs } from "../engine/grade.ts";
import { libraryRecipe, libraryRecipes, strategy, teamRecipe } from "../engine/library.ts";
import { type ReplayTrade, replay } from "./backtest.ts";
import { type Baselines, baselineFailure, baselines } from "./benchmarks.ts";
import { monteCarlo } from "./montecarlo.ts";
import { bootstrapLowerMean, deflatedSharpe, summarize } from "./stats.ts";
import { tooGood } from "./tooGood.ts";
import { addMonths } from "./walkforward.ts";

/**
 * The strategy lab. Every rule in the strategy library (engine/library.ts), long and short, is replayed
 * over as much free history as there is, with harsh costs, and has to pass a luck filter before it may
 * paper trade live:
 *
 * 1. Out of sample, walk-forward: each quarter is traded only in the market conditions (bull, bear,
 *    choppy) where the rule had made money before that quarter began. The rule never sees a quarter
 *    before trading it, and the result of every quarter is kept: that is its honest record.
 * 2. Enough trades (30) and a positive average after costs.
 * 3. The deflated Sharpe ratio, counting every variant ever tried in the trial ledger, not just this one.
 * 4. A bootstrap floor: resampling its trades, the worst 5% of averages must still be above zero.
 * 5. It must beat buying and holding SPY over the same days, after the deflated Sharpe's luck haircut.
 * 6. Monte Carlo: positive on most synthetic price histories, not just the one real past.
 * 7. A look-ahead check: rerun with the future cut off; every trade before the cut must be identical.
 *
 * Then team-ups (two rules that must both fire), and refinements of each survivor's entry and exit, all
 * through the same filter and all counted as trials. The best survivors (at most 10) become the
 * council (lab/council.ts), which paper trades live in shadow. No AI takes part in any of it: the
 * Claude agents know how history turned out, so the past is graded by plain code only.
 */

export const LAB = {
  /** As far back as the free data goes: Alpaca's SIP daily bars start in 2016. */
  stocksFrom: "2016-01-01",
  cryptoFrom: "2018-01-01",
  /** Small caps: recent years only, because free data leaves out the ones that were delisted. */
  smallYears: 3,
  /** Before the first out-of-sample quarter, at most this much history to learn from. */
  firstTestYears: 2,
  minTrades: 30,
  /**
   * The lock box: the newest stretch of the out-of-sample record, at most this many months and at most
   * half of it. Nothing is chosen on it (team-ups, refinements, the best variant of a rule); it is only
   * the last test, which a rule must pass with a positive average.
   */
  lockBoxMonths: 12,
  /** Out-of-sample trades before the lock box a rule needs to be picked for team-ups or refinement. */
  minPickTrades: 20,
  /** Trades in the lock box a survivor needs. */
  minLockTrades: 10,
  dsrProbability: 0.95,
  /** Trades in a market condition before the rule may trade in it. */
  minRegimeTrades: 10,
  mcRuns: 30,
  mcPositiveShare: 0.7,
  /** Library rules per market and side that go on to team-ups. */
  teamTop: 6,
  /** The council's size. */
  councilSize: 10,
  /** A full rebuild runs when the last one is this old (a quarterly retest). */
  retestDays: 91,
  /** Live, a member is benched once it is this far below its best, in R. */
  killDrawdownR: 8,
} as const;

export type Market = "large" | "small" | "crypto";
export type RegimeName = "bull" | "bear" | "chop";
const REGIMES: readonly RegimeName[] = ["bull", "bear", "chop"];

export const MARKET_LABEL: Record<Market, string> = {
  large: "large caps and ETFs",
  small: "small caps ($5 to $20)",
  crypto: "crypto",
};

/** Large caps and ETFs the lab tests on, on top of the watch list. Today's names: survivorship applies. */
export const LAB_LARGE = [
  "AAPL",
  "MSFT",
  "NVDA",
  "AMZN",
  "GOOGL",
  "META",
  "TSLA",
  "AMD",
  "AVGO",
  "ORCL",
  "ADBE",
  "CRM",
  "INTC",
  "CSCO",
  "QCOM",
  "TXN",
  "IBM",
  "JPM",
  "BAC",
  "WFC",
  "GS",
  "MS",
  "V",
  "MA",
  "JNJ",
  "PFE",
  "MRK",
  "UNH",
  "LLY",
  "XOM",
  "CVX",
  "KO",
  "PEP",
  "PG",
  "WMT",
  "COST",
  "HD",
  "MCD",
  "NKE",
  "DIS",
  "NFLX",
  "BA",
  "CAT",
  "GE",
  "HON",
  "UPS",
  "SPY",
  "QQQ",
  "IWM",
  "DIA",
  "XLF",
  "XLE",
  "XLK",
  "XLV",
  "XLY",
  "XLP",
  "XLI",
  "XLU",
  "GLD",
  "TLT",
];

/** One market's prices and settings for the lab. */
export interface LabGroup {
  market: Market;
  series: Map<string, Bar[]>;
  /** First and last day a trade may be planned for. */
  from: string;
  to: string;
  /** The first out-of-sample quarter starts here. */
  testFrom: string;
  config: DeskConfig;
  /** SPY's bars, for the buy-and-hold comparison. */
  spy: readonly Bar[];
  /** The market condition on a date, from SPY (stocks) or bitcoin (crypto). */
  regimeOf: (date: string) => RegimeName | null;
  /** The days the strategy's daily returns are counted on: SPY's sessions, or every crypto day. */
  calendar: readonly string[];
}

export interface Candidate {
  recipe: Recipe;
  market: Market;
  kind: "single" | "team" | "refined";
  /** Every trade of the full replay, before the walk-forward gate. */
  allTrades: number;
  /** The out-of-sample record. */
  oos: {
    trades: number;
    avgR: number | null;
    totalR: number;
    winRate: number | null;
    maxDrawdownR: number;
    from: string;
  };
  /** The out-of-sample record before the lock box: the only part choices are made on. */
  pick: { trades: number; avgR: number | null };
  /** The lock box: the newest months, used only as the final test. */
  lock: { trades: number; avgR: number | null; from: string };
  /** Where it may trade now, learned from all its history. */
  regimes: RegimeName[];
  byRegime: Record<RegimeName, { trades: number; avgR: number | null }>;
  dsr: number | null;
  bootLow: number | null;
  /** Annualized: its Sharpe ratio, the same after the luck haircut, and buy-and-hold SPY's. */
  sharpe: number | null;
  haircut: number | null;
  spySharpe: number | null;
  mc: number | null;
  lookAhead: "ok" | "leak" | null;
  /** Out of sample, beside being in every day and a one-line forecast (lab/benchmarks.ts). */
  baselines?: Baselines;
  verdict: "survivor" | "failed";
  reason: string;
}

// --- Harsh costs ---

/**
 * Pessimistic costs: three times the desk's slippage and at least 10 bps a side; more at the open, where
 * pre-market and opening spreads are wide; more for small caps; borrow fees for shorts by the day held;
 * and for crypto a 0.25% fee a side on top of 25 bps of slippage.
 */
export function harshCosts(market: Market, base: Costs): (p: Proposal, holdDays: number) => Costs {
  return (p, holdDays) => {
    const atOpen = p.anchor === "open" || /gap|news/.test(p.why);
    if (market === "crypto") {
      const fee = (25 + (p.side === "short" ? (10 / 365) * 100 * holdDays : 0)) / 10_000;
      return { slippageBps: 25 + (atOpen ? 10 : 0), commissionPerShare: p.lastClose * fee };
    }
    const small = market === "small" || p.lastClose * p.avgVolume < 20_000_000;
    const slippageBps = Math.max(10, 3 * base.slippageBps) + (atOpen ? 10 : 0) + (small ? 20 : 0);
    // Borrow: 3% a year for a large cap, 20% for a small one, charged per day held (half on each side).
    const borrowBps = p.side === "short" ? ((small ? 20 : 3) / 252) * 100 * holdDays : 0;
    return {
      slippageBps,
      commissionPerShare: base.commissionPerShare + (p.lastClose * borrowBps) / 2 / 10_000,
      // A stock order still pays the broker's minimum per order, weighed against the commission alone:
      // a short's borrow is paid on top of it, never counted toward it.
      ...(base.commissionMinPerOrder
        ? {
            commissionMinPerOrder: base.commissionMinPerOrder,
            brokerCommissionPerShare: base.commissionPerShare,
          }
        : {}),
    };
  };
}

// --- Market conditions ---

/** Bull: above its 200-day with the 50-day above the 200. Bear: the reverse. Anything else: choppy. */
export function regimeMap(bars: readonly Bar[]): Map<string, RegimeName> {
  const out = new Map<string, RegimeName>();
  let s50 = 0;
  let s200 = 0;
  for (let i = 0; i < bars.length; i++) {
    const c = (bars[i] as Bar).close;
    s50 += c;
    s200 += c;
    if (i >= 50) s50 -= (bars[i - 50] as Bar).close;
    if (i >= 200) s200 -= (bars[i - 200] as Bar).close;
    if (i < 199) continue;
    const a50 = s50 / 50;
    const a200 = s200 / 200;
    out.set(
      (bars[i] as Bar).date,
      c > a200 && a50 > a200 ? "bull" : c < a200 && a50 < a200 ? "bear" : "chop",
    );
  }
  return out;
}

/** The condition on `date` or the last day before it that has one. */
export function regimeLookup(map: ReadonlyMap<string, RegimeName>): (date: string) => RegimeName | null {
  const dates = [...map.keys()].sort();
  return (date) => {
    let lo = 0;
    let hi = dates.length - 1;
    let found: string | null = null;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if ((dates[mid] as string) <= date) {
        found = dates[mid] as string;
        lo = mid + 1;
      } else hi = mid - 1;
    }
    return found ? (map.get(found) ?? null) : null;
  };
}

// --- Out of sample, walk-forward ---

/** Regimes where a set of trades made money: enough trades there, and a positive average. */
export function winningRegimes(
  trades: readonly ReplayTrade[],
  regimeOf: (date: string) => RegimeName | null,
  minTrades: number = LAB.minRegimeTrades,
): RegimeName[] {
  return REGIMES.filter((r) => {
    const rs = trades
      .filter((t) => t.worst.fill !== null && regimeOf(t.proposal.basedOn) === r)
      .map((t) => t.worst.r);
    return rs.length >= minTrades && rs.reduce((a, b) => a + b, 0) / rs.length > 0;
  });
}

/**
 * The walk-forward record: quarter by quarter from `testFrom`, a trade counts only if its market
 * condition was a winning one on everything before that quarter began.
 */
export function walkForwardGate(
  trades: readonly ReplayTrade[],
  regimeOf: (date: string) => RegimeName | null,
  testFrom: string,
  to: string,
): ReplayTrade[] {
  const out: ReplayTrade[] = [];
  for (let q = testFrom; q <= to; q = addMonths(q, 3)) {
    const next = addMonths(q, 3);
    const before = trades.filter((t) => t.worst.tradeDate < q);
    const allowed = new Set(winningRegimes(before, regimeOf));
    for (const t of trades) {
      if (t.proposal.basedOn < q || t.proposal.basedOn >= next) continue;
      const r = regimeOf(t.proposal.basedOn);
      if (r && allowed.has(r)) out.push(t);
    }
  }
  return out;
}

/** Where a group's lock box starts: the newest `LAB.lockBoxMonths`, at most half the out-of-sample span. */
export function lockFrom(group: Pick<LabGroup, "testFrom" | "to">): string {
  const full = addMonths(group.to, -LAB.lockBoxMonths);
  const span = (Date.parse(`${group.to}T00:00:00Z`) - Date.parse(`${group.testFrom}T00:00:00Z`)) / 86_400_000;
  const half = new Date(Date.parse(`${group.testFrom}T00:00:00Z`) + (span / 2) * 86_400_000)
    .toISOString()
    .slice(0, 10);
  return [full, half].sort()[1] as string;
}

// --- Against buy-and-hold SPY ---

const sharpeOf = (xs: readonly number[]) => {
  if (xs.length < 2) return null;
  const m = xs.reduce((a, b) => a + b, 0) / xs.length;
  const sd = Math.sqrt(xs.reduce((s, x) => s + (x - m) ** 2, 0) / xs.length);
  return sd > 0 ? m / sd : null;
};

/** Daily returns of a set of trades on the paper account, one per calendar day (zero when flat). */
export function dailyReturns(
  trades: readonly ReplayTrade[],
  calendar: readonly string[],
  account: number,
): number[] {
  const pnl = new Map<string, number>();
  for (const t of trades) pnl.set(t.worst.tradeDate, (pnl.get(t.worst.tradeDate) ?? 0) + t.worst.pnl);
  return calendar.map((d) => (pnl.get(d) ?? 0) / account);
}

/** SPY's annualized Sharpe ratio from buying and holding it between two dates. */
export function spySharpe(spy: readonly Bar[], from: string, to: string): number | null {
  const window = spy.filter((b) => b.date >= from && b.date <= to);
  const rets = window.slice(1).map((b, i) => b.close / (window[i] as Bar).close - 1);
  const s = sharpeOf(rets);
  return s === null ? null : s * Math.sqrt(252);
}

// --- The look-ahead check ---

/**
 * Freqtrade's look-ahead check, applied to the whole replay: run it again with every bar after a cutoff
 * removed. Any trade that finished before the cutoff must come out the same, or the rule (or the replay)
 * was reading the future.
 */
export function lookAheadCheck(
  recipe: Recipe,
  group: LabGroup,
  costsFor: (p: Proposal, hold: number) => Costs,
  cutoffs: readonly number[] = [0.4, 0.7],
): "ok" | "leak" {
  const opts = { costsFor };
  const full = replay(recipe, group.series, group.config, group.from, group.to, null, opts);
  const dates = group.calendar.filter((d) => d >= group.from && d <= group.to);
  for (const share of cutoffs) {
    const cut = dates[Math.floor(dates.length * share)];
    if (!cut) continue;
    const cutSeries = new Map([...group.series].map(([s, bars]) => [s, bars.filter((b) => b.date <= cut)]));
    const part = replay(recipe, cutSeries, group.config, group.from, cut, null, opts);
    const key = (t: ReplayTrade) => `${t.proposal.id}|${t.worst.status}|${t.worst.r}`;
    const expect = full.filter((t) => t.worst.tradeDate < cut).map(key);
    const got = part.filter((t) => t.worst.tradeDate < cut).map(key);
    if (expect.length !== got.length || expect.some((k, i) => k !== got[i])) return "leak";
  }
  return "ok";
}

// --- One candidate through the filter ---

/** A recipe and market, as the trial ledger knows it: the same genes on another market is another try. */
const trialGenes = (recipe: Recipe, market: Market) => JSON.stringify({ ...recipe.genes, market });

/** Distinct variants ever tried, across every kind of test in the trial ledger. */
export const variantsTried = (ledger: Ledger) => new Set(ledger.trials().map((t) => t.genes)).size;

interface Replayed {
  candidate: Candidate;
  oosTrades: ReplayTrade[];
}

export function replayCandidate(
  recipe: Recipe,
  group: LabGroup,
  kind: Candidate["kind"],
  ledger: Ledger,
): Replayed {
  const costsFor = harshCosts(group.market, group.config.costs);
  const trades = replay(recipe, group.series, group.config, group.from, group.to, null, { costsFor });
  const filled = trades.filter((t) => t.worst.fill !== null);
  const oosTrades = walkForwardGate(trades, group.regimeOf, group.testFrom, group.to).filter(
    (t) => t.worst.fill !== null,
  );
  const s = summarize(oosTrades.map((t) => t.worst));
  const lockStart = lockFrom(group);
  const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
  const pickRs = oosTrades.filter((t) => t.proposal.basedOn < lockStart).map((t) => t.worst.r);
  const lockRs = oosTrades.filter((t) => t.proposal.basedOn >= lockStart).map((t) => t.worst.r);
  const byRegime = Object.fromEntries(
    REGIMES.map((r) => {
      const rs = filled.filter((t) => group.regimeOf(t.proposal.basedOn) === r).map((t) => t.worst.r);
      return [r, { trades: rs.length, avgR: rs.length ? rs.reduce((a, b) => a + b, 0) / rs.length : null }];
    }),
  ) as Candidate["byRegime"];
  ledger.addTrial({
    recipeId: recipe.id,
    genes: trialGenes(recipe, group.market),
    kind: "lab",
    dateFrom: group.from,
    dateTo: group.to,
    symbols: `${group.market}:${group.series.size}`,
    trades: s.filled,
    avgR: s.avgR,
    totalR: s.totalR,
    avgRBest: summarize(oosTrades.map((t) => t.best)).avgR,
  });
  return {
    oosTrades,
    candidate: {
      recipe,
      market: group.market,
      kind,
      allTrades: filled.length,
      oos: {
        trades: s.filled,
        avgR: s.avgR,
        totalR: Math.round(s.totalR * 100) / 100,
        winRate: s.winRate,
        maxDrawdownR: Math.round(s.maxDrawdownR * 100) / 100,
        from: group.testFrom,
      },
      pick: { trades: pickRs.length, avgR: mean(pickRs) },
      lock: { trades: lockRs.length, avgR: mean(lockRs), from: lockStart },
      regimes: winningRegimes(filled, group.regimeOf),
      byRegime,
      dsr: null,
      bootLow: null,
      sharpe: null,
      haircut: null,
      spySharpe: null,
      mc: null,
      lookAhead: null,
      verdict: "failed",
      reason: "not judged yet",
    },
  };
}

/**
 * The cheap checks, with `trials` variants tried: trades, average, deflated Sharpe, bootstrap floor
 * and buy-and-hold SPY. Returns the first one failed, in plain words, or null.
 */
export function judge(r: Replayed, group: LabGroup, trials: number): string | null {
  const c = r.candidate;
  const rs = r.oosTrades.map((t) => t.worst.r);
  const dsr = deflatedSharpe(rs, trials);
  c.dsr = dsr ? Math.round(dsr.probability * 1000) / 1000 : null;
  const boot = bootstrapLowerMean(rs, 0.05, 1000, 3);
  c.bootLow = boot === null ? null : Math.round(boot * 1000) / 1000;
  const days = group.calendar.filter((d) => d >= group.testFrom && d <= group.to);
  const perYear = group.market === "crypto" ? 365 : 252;
  const daily = dailyReturns(r.oosTrades, days, group.config.account.size);
  const dd = deflatedSharpe(daily, trials);
  c.sharpe = dd ? Math.round(dd.sharpe * Math.sqrt(perYear) * 100) / 100 : null;
  c.haircut = dd ? Math.round((dd.sharpe - dd.luckBar) * Math.sqrt(perYear) * 100) / 100 : null;
  const spy = spySharpe(group.spy, group.testFrom, group.to);
  c.spySharpe = spy === null ? null : Math.round(spy * 100) / 100;

  if (c.oos.trades < LAB.minTrades)
    return `only ${c.oos.trades} out-of-sample trades (needs ${LAB.minTrades})`;
  if ((c.oos.avgR ?? 0) <= 0) return `lost money out of sample after costs (${fmtR(c.oos.avgR)} a trade)`;
  if (c.lock.trades < LAB.minLockTrades)
    return `only ${c.lock.trades} trades in the untouched final months from ${c.lock.from} (needs ${LAB.minLockTrades})`;
  if ((c.lock.avgR ?? 0) <= 0)
    return `lost money in the untouched final months from ${c.lock.from} (${fmtR(c.lock.avgR)} a trade)`;
  const suspicious = tooGood(r.oosTrades.map((t) => t.worst));
  if (suspicious) return `looks too good to trust: ${suspicious}`;
  c.baselines = baselines({
    trades: r.oosTrades,
    series: group.series,
    hold: c.recipe.genes.holdDays ?? 1,
    from: group.from,
    testFrom: group.testFrom,
    to: group.to,
  });
  const behind = baselineFailure(c.baselines);
  if (behind) return behind;
  if ((c.dsr ?? 0) < LAB.dsrProbability)
    return `could be luck: ${pct(c.dsr)} chance the edge is real after ${trials} variants tried (needs ${pct(LAB.dsrProbability)})`;
  if ((c.bootLow ?? 0) <= 0)
    return `its worst 5% of resampled averages is ${fmtR(c.bootLow)} (needs above 0)`;
  if (c.haircut === null || c.spySharpe === null || c.haircut <= c.spySharpe)
    return `did not beat buying and holding SPY after the luck haircut (Sharpe ${c.haircut ?? "n/a"} vs SPY ${c.spySharpe ?? "n/a"})`;
  return null;
}

/** The expensive checks: Monte Carlo and look-ahead. Returns the first one failed, or null. */
export function deepJudge(c: Candidate, group: LabGroup, runs: number = LAB.mcRuns): string | null {
  const costsFor = harshCosts(group.market, group.config.costs);
  c.lookAhead = lookAheadCheck(c.recipe, group, costsFor);
  if (c.lookAhead === "leak") return "look-ahead check failed: it changed when the future was cut off";
  const mc = monteCarlo(c.recipe, group.series, group.config, group.from, group.to, runs, 11, 5, {
    costsFor,
  });
  c.mc = mc.positiveShare === null ? null : Math.round(mc.positiveShare * 100) / 100;
  if ((c.mc ?? 0) < LAB.mcPositiveShare)
    return `positive in only ${pct(c.mc)} of ${runs} synthetic histories (needs ${pct(LAB.mcPositiveShare)})`;
  return null;
}

/** Entry and exit variants of a survivor: break of the high, the open or a pullback; targets, time or trail. */
export function refinements(recipe: Recipe): Recipe[] {
  const g = recipe.genes;
  const hold = g.holdDays ?? 1;
  const out: Recipe[] = [];
  for (const anchor of ["range", "open", "pullback"] as const)
    for (const exit of ["targets", "time", "trail"] as const) {
      if ((g.anchor ?? "range") === anchor && (g.exit ?? "targets") === exit) continue;
      // A trailing stop needs days to trail: a one-day rule tries it as a three-day hold.
      const genes = { ...g, anchor, exit, ...(exit === "trail" && hold === 1 ? { holdDays: 3 } : {}) };
      const s = strategy(g.setup);
      const base = s ? libraryRecipe(s, g.side, genes, `-${anchor}-${exit}`) : null;
      out.push(
        base ?? {
          ...recipe,
          id: `${recipe.id}~${anchor}-${exit}`,
          name: `${recipe.name}-${anchor}-${exit}`,
          genes,
        },
      );
    }
  return out;
}

// --- The whole run ---

export interface LabReport {
  at: string;
  markets: { market: Market; symbols: number; from: string; testFrom: string; to: string }[];
  trials: number;
  candidates: Candidate[];
  /** Survivors, best first: the council is the top LAB.councilSize. */
  survivors: Candidate[];
}

/** Best first, on the record before the lock box only, so the final months never pick the winner. */
const rank = (a: Candidate, b: Candidate) =>
  (b.pick.avgR ?? Number.NEGATIVE_INFINITY) - (a.pick.avgR ?? Number.NEGATIVE_INFINITY) ||
  b.pick.trades - a.pick.trades;

/** Good enough, before the lock box, to be built on (team-ups and refinements). */
const pickable = (c: Candidate) => c.pick.trades >= LAB.minPickTrades && (c.pick.avgR ?? 0) > 0;

/**
 * Runs the library through the filter on each market, then team-ups, then refinements. Pure apart from
 * the trial ledger (every candidate is recorded there). `log` gets progress lines.
 */
export function runLab(opts: {
  groups: readonly LabGroup[];
  ledger: Ledger;
  now?: Date;
  /** The rules to test: the whole library by default. */
  recipes?: readonly Recipe[];
  mcRuns?: number;
  log?: (line: string) => void;
}): LabReport {
  const log = opts.log ?? (() => {});
  const all: Replayed[] = [];
  const groupOf = new Map<Replayed, LabGroup>();
  const add = (r: Replayed, g: LabGroup) => {
    all.push(r);
    groupOf.set(r, g);
  };
  const singles = opts.recipes ?? libraryRecipes();

  for (const group of opts.groups) {
    log(`${MARKET_LABEL[group.market]}: ${group.series.size} symbols, ${group.from} to ${group.to}`);
    const mine: Replayed[] = [];
    for (const recipe of singles) {
      const r = replayCandidate(recipe, group, "single", opts.ledger);
      mine.push(r);
      add(r, group);
    }
    // Team-ups: the best few rules a side, chosen on the record before the lock box.
    for (const side of ["long", "short"] as const) {
      const top = mine
        .filter((r) => r.candidate.recipe.genes.side === side && pickable(r.candidate))
        .sort((a, b) => rank(a.candidate, b.candidate))
        .slice(0, LAB.teamTop);
      for (let i = 0; i < top.length; i++)
        for (let j = i + 1; j < top.length; j++) {
          const team = teamRecipe([
            (top[i] as Replayed).candidate.recipe,
            (top[j] as Replayed).candidate.recipe,
          ]);
          add(replayCandidate(team, group, "team", opts.ledger), group);
        }
    }
  }

  const deep = new Map<Replayed, string | null>();
  const verdict = (r: Replayed, trials: number) => {
    const g = groupOf.get(r) as LabGroup;
    const cheap = judge(r, g, trials);
    if (cheap) return cheap;
    if (!deep.has(r)) deep.set(r, deepJudge(r.candidate, g, opts.mcRuns ?? LAB.mcRuns));
    return deep.get(r) ?? null;
  };

  // Refine each rule that did well before the lock box: its entry and exit, one variant at a time.
  const early = all.filter((r) => pickable(r.candidate));
  for (const r of early) {
    const g = groupOf.get(r) as LabGroup;
    for (const v of refinements(r.candidate.recipe)) add(replayCandidate(v, g, "refined", opts.ledger), g);
  }

  // Final verdicts, every candidate judged with every variant counted.
  const trials = variantsTried(opts.ledger);
  for (const r of all) {
    const reason = verdict(r, trials);
    r.candidate.verdict = reason === null ? "survivor" : "failed";
    r.candidate.reason = reason ?? "survived every check";
  }
  // One survivor per rule and market: the best of a rule's variants.
  const best = new Map<string, Candidate>();
  for (const c of all
    .map((r) => r.candidate)
    .filter((c) => c.verdict === "survivor")
    .sort(rank)) {
    const key = `${c.market}:${c.recipe.genes.team?.join("+") ?? c.recipe.genes.setup}:${c.recipe.genes.side}`;
    if (!best.has(key)) best.set(key, c);
  }
  const report: LabReport = {
    at: (opts.now ?? new Date()).toISOString(),
    markets: opts.groups.map((g) => ({
      market: g.market,
      symbols: g.series.size,
      from: g.from,
      testFrom: g.testFrom,
      to: g.to,
    })),
    trials,
    candidates: all.map((r) => r.candidate),
    survivors: [...best.values()].sort(rank),
  };
  return report;
}

const LAB_REPORT = "lab:report";

/** The last lab run, without its full recipe list (for the dashboard and the weekly note). */
export function lastLab(ledger: Ledger): LabReport | null {
  try {
    const raw = ledger.getState(LAB_REPORT);
    return raw ? (JSON.parse(raw) as LabReport) : null;
  } catch {
    return null;
  }
}

export function saveLab(ledger: Ledger, report: LabReport): void {
  ledger.setState(LAB_REPORT, JSON.stringify(report));
}

/** Is a full rebuild due (none yet, or the last one is a quarter old)? */
export function labDue(ledger: Ledger, now = new Date()): boolean {
  const last = lastLab(ledger);
  return !last || now.getTime() - new Date(last.at).getTime() >= LAB.retestDays * 86_400_000;
}

/** Plain lines for the phone and the log: what was tested and what survived. */
export function labSummary(report: LabReport): string[] {
  const count = (kind: Candidate["kind"]) => report.candidates.filter((c) => c.kind === kind).length;
  const lines = [
    `STRATEGY LAB: ${count("single")} rule tests, ${count("team")} team-ups and ${count("refined")} refinements on ${report.markets.map((m) => MARKET_LABEL[m.market]).join(", ")}; ${report.trials} variants counted against luck.`,
  ];
  if (report.survivors.length === 0)
    lines.push(
      "Nothing survived every check. That is a common, honest result: the council stays empty and nothing paper trades from the lab until something does.",
    );
  else {
    lines.push(`${report.survivors.length} survived every check:`);
    for (const c of report.survivors.slice(0, LAB.councilSize)) lines.push(`- ${candidateLine(c)}`);
  }
  const reasons = new Map<string, number>();
  for (const c of report.candidates.filter((x) => x.verdict === "failed")) {
    const key = c.reason.split(/[:(]/)[0]?.trim() ?? c.reason;
    reasons.set(key, (reasons.get(key) ?? 0) + 1);
  }
  const top = [...reasons].sort((a, b) => b[1] - a[1]).slice(0, 4);
  if (top.length)
    lines.push(`Most common reasons to fail: ${top.map(([r, n]) => `${r} (${n})`).join("; ")}.`);
  return lines;
}

export function candidateLine(c: Candidate): string {
  return `${c.recipe.name} on ${MARKET_LABEL[c.market]}: ${c.oos.trades} out-of-sample trades, ${fmtR(c.oos.avgR)} a trade, deflated Sharpe ${pct(c.dsr)}, Sharpe ${c.haircut ?? "n/a"} after the luck haircut vs SPY ${c.spySharpe ?? "n/a"}, trades in ${c.regimes.join("/") || "no"} markets${c.lock ? `, untouched final months ${fmtR(c.lock.avgR)} a trade over ${c.lock.trades}` : ""}`;
}

export const fmtR = (r: number | null) => (r === null ? "n/a" : `${r >= 0 ? "+" : ""}${r.toFixed(2)}R`);
const pct = (x: number | null) => (x === null ? "n/a" : `${Math.round(x * 100)}%`);
