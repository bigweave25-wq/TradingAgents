import { writeFileSync } from "node:fs";
import { completedBars } from "../core/clock.ts";
import type { Ledger } from "../core/db.ts";
import { fmtMoney, fmtPct, fmtR, printSummary, table } from "../core/report.ts";
import type { Bar, DeskConfig, Outcome, Proposal, Recipe } from "../core/types.ts";
import { type DailyBarsProvider, DataError } from "../data/provider.ts";
import { type Costs, commissionDollars, gradeHold } from "../engine/grade.ts";
import { needOf } from "../engine/library.ts";
import { runSetup } from "../engine/setups.ts";
import { LINKED, linkedTo, type Position } from "../risk/linked.ts";
import { type PastTrade, protectionsOn } from "../risk/protections.ts";
import { type Dial3, LONGS_BELOW_TREND, regimeOn, threeStepSeries, trendSeries } from "../risk/regime.ts";
import { type DeskState, rule, withoutShortsSwitch } from "../risk/riskDesk.ts";
import { type DeflatedSharpe, deflatedSharpe, groupBy, summarize } from "./stats.ts";

/**
 * Theo's lab, version 0: replays code rules day by day over past prices. Each day a recipe sees only
 * the bars before it, the Risk Desk applies its per-trade limits and the daily alert budget, and every
 * idea is graded with the same function as the live journal. Every run goes into the trial ledger.
 *
 * The protections (cooldown after a stop, pause after a losing streak) and the limit on day trades open at
 * once are replayed as live.
 * Not yet replayed: the daily and weekly stops and the drawdown halt (they depend on the order of
 * trades within a day, which daily bars cannot show). Walk-forward tests and the random-entry
 * baseline are in walkforward.ts; the sealed vault is still to come.
 */

export interface ReplayTrade {
  proposal: Proposal;
  shares: number;
  worst: Outcome;
  best: Outcome;
}

export function freshState(config: DeskConfig): DeskState {
  return {
    equity: config.account.size,
    peakEquity: config.account.size,
    pnlToday: 0,
    pnlThisWeek: 0,
    lossesToday: 0,
    alertsToday: 0,
    openTrades: 0,
    symbolsToday: new Set(),
    stoppedToday: new Set(),
    killSwitch: false,
    halted: false,
  };
}

/**
 * Replays one recipe. Pure: no network, no ledger. Given the regime symbol's bars and a `regime`
 * setting, longs are skipped on days the market-mood rule would have held them back, as live.
 */
export function replay(
  recipe: Recipe,
  series: ReadonlyMap<string, readonly Bar[]>,
  config: DeskConfig,
  from: string,
  to?: string,
  regimeBars?: readonly Bar[] | null,
  opts: ReplayOptions = {},
): ReplayTrade[] {
  // Research grades shorts whatever the live shorts switch says: it only keeps shorts off the phone.
  const ruleConfig = withoutShortsSwitch(config);
  const mood = config.regime && regimeBars ? config.regime : null;
  // The trend dial, as live: in a downtrend shorts go first and longs are cut to LONGS_BELOW_TREND a day
  // at half size (the Risk Desk applies the size from state.trend).
  // With `dial: 3` (lab only) the three-step dial: caution sizes longs down and favors neither side.
  const trendOn: Map<string, Dial3> | null =
    mood && regimeBars
      ? opts.dial === 3
        ? threeStepSeries(regimeBars, mood.days)
        : trendSeries(regimeBars, mood.days)
      : null;
  const trendAt = (date: string): Dial3 | undefined => {
    if (!trendOn || !regimeBars) return undefined;
    let found: Dial3 | undefined;
    for (let i = regimeBars.length - 1; i >= 0; i--) {
      const d = (regimeBars[i] as Bar).date;
      if (d <= date && trendOn.has(d)) {
        found = trendOn.get(d);
        break;
      }
    }
    return found;
  };
  // Each morning's ideas across the watch list, before the Risk Desk.
  const mornings = new Map<string, { proposal: Proposal; bar: Bar; held: Bar[] }[]>();
  const hold = recipe.genes.holdDays ?? 1;
  // A setup reads at most needOf(recipe) bars; a window well past that keeps the replay fast without
  // changing any answer (the ATR's smoothing has long settled by then).
  const span = Math.max(300, needOf(recipe) + 60);
  for (const [symbol, bars] of series) {
    for (let i = 1; i < bars.length; i++) {
      const day = bars[i] as Bar;
      if (day.date < from || (to && day.date > to)) continue;
      const idea = runSetup(symbol, bars.slice(Math.max(0, i - span), i), recipe);
      if (!idea) continue;
      const proposal: Proposal = { ...idea, id: `${idea.basedOn}:${symbol}:${recipe.id}`, runId: "replay" };
      const list = mornings.get(day.date) ?? [];
      const held = bars.slice(i, i + hold);
      // A swing hold that runs past the data is left out: its result is not known yet.
      if (held.length < hold) continue;
      list.push({ proposal, bar: day, held });
      mornings.set(day.date, list);
    }
  }
  const trades: ReplayTrade[] = [];
  const past: PastTrade[] = [];
  // Open positions for the linked-trade check, each until its exit day; prices only up to the idea's day.
  let openPos: (Position & { until: string })[] = [];
  const indexOf = new Map(
    [...series].map(([s, bars]) => [s, new Map(bars.map((b, i) => [b.date, i] as const))] as const),
  );
  const upTo = (basedOn: string) =>
    new Map(
      [...series].map(([s, bars]) => {
        const i = indexOf.get(s)?.get(basedOn);
        return [s, i === undefined ? [] : bars.slice(Math.max(0, i - LINKED.lookback - 1), i + 1)] as const;
      }),
    );
  // Multi-day positions still on: each ties up cash until the session it exits on (as the live desk).
  let carried: { exit: string; value: number }[] = [];
  for (const date of [...mornings.keys()].sort()) {
    carried = carried.filter((c) => c.exit >= date);
    openPos = openPos.filter((o) => o.until >= date);
    const guard = protectionsOn(past, date, config.protections);
    const basedOn = (mornings.get(date) ?? [])[0]?.proposal.basedOn ?? date;
    const trend = trendAt(basedOn);
    const state = {
      ...freshState(config),
      openTrades: carried.length,
      capitalInUse: carried.reduce((t, c) => t + c.value, 0),
      // The live desk's limit on day trades open at once (risk/riskDesk.ts): the morning's ideas are all
      // approved before the open, so none has finished to free its place.
      openDayTrades: new Set<string>(),
      coolingOff: guard.coolingOff,
      pause: guard.pause,
      ...(trend ? { trend } : {}),
    };
    const favored = trend === "down" ? "short" : trend === "caution" ? null : "long";
    const ideas = (mornings.get(date) ?? []).sort(
      (a, b) =>
        Number(b.proposal.side === favored) - Number(a.proposal.side === favored) ||
        b.proposal.score - a.proposal.score,
    );
    let longs = 0;
    for (const { proposal, held } of ideas) {
      if (trend === "down" && proposal.side === "long" && longs >= LONGS_BELOW_TREND) continue;
      const ruling = rule(proposal, state, ruleConfig, hold);
      if (!ruling.approved) continue;
      if (
        openPos.some((o) => o.side === proposal.side) &&
        linkedTo(proposal, openPos, upTo(proposal.basedOn), () => null, config.risk.maxCorrelation)
      )
        continue;
      const far = proposal.side === "long" ? proposal.entryHigh : proposal.entryLow;
      state.capitalInUse += ruling.shares * far;
      if (proposal.side === "long") longs++;
      state.alertsToday++;
      (state.symbolsToday as Set<string>).add(proposal.symbol);
      if (hold <= 1) state.openDayTrades.add(proposal.id);
      const plan = { ...proposal, shares: ruling.shares };
      const costs = opts.costsFor?.(proposal, hold) ?? config.costs;
      const worst = gradeHold(proposal.id, plan, held, costs, "worst", hold);
      trades.push({
        proposal,
        shares: ruling.shares,
        worst,
        best: gradeHold(proposal.id, plan, held, costs, "best", hold),
      });
      if (worst.fill !== null)
        openPos.push({ symbol: proposal.symbol, side: proposal.side, until: worst.tradeDate });
      if (hold > 1 && worst.fill !== null)
        carried.push({ exit: worst.tradeDate, value: ruling.shares * far });
      past.push({
        symbol: proposal.symbol,
        tradeDate: worst.tradeDate,
        status: worst.status,
        pnl: worst.pnl,
        filled: worst.fill !== null,
      });
    }
  }
  return trades;
}

/** What trading costs take from a filled trade on average, in R of its planned risk. */
export interface CostPerTrade {
  filled: number;
  slippageR: number;
  commissionR: number;
  /** Average commission in dollars a filled trade. */
  commission: number;
}

/**
 * The average cost of a filled trade in R: slippage on the way in and out at the far end of the range,
 * and the commission with its per-order minimum (engine/grade.ts commissionDollars). Null with no fills.
 */
export function costPerTrade(trades: readonly ReplayTrade[], costs: Costs): CostPerTrade | null {
  const filled = trades.filter((t) => t.worst.fill !== null && t.shares > 0);
  if (filled.length === 0) return null;
  let slippageR = 0;
  let commissionR = 0;
  let commission = 0;
  for (const t of filled) {
    const p = t.proposal;
    const far = p.side === "long" ? p.entryHigh : p.entryLow;
    const risk = Math.abs(far - p.stop);
    if (!(risk > 0)) continue;
    const fee = commissionDollars(t.shares, costs);
    commission += fee;
    commissionR += fee / (t.shares * risk);
    slippageR += (2 * far * (costs.slippageBps / 10_000)) / risk;
  }
  const n = filled.length;
  return { filled: n, slippageR: slippageR / n, commissionR: commissionR / n, commission: commission / n };
}

export function costLine(c: CostPerTrade, costs: Costs): string {
  const r = (x: number) => `${x.toFixed(3)}R`;
  const min = costs.commissionMinPerOrder
    ? `, at least ${fmtMoney(costs.commissionMinPerOrder)} an order, up to 4 orders a trade`
    : ", no per-order minimum";
  return (
    `costs a filled trade: ${r(c.slippageR + c.commissionR)} on average ` +
    `(slippage ${r(c.slippageR)}, commission ${r(c.commissionR)}: ${fmtMoney(c.commission)}${min})`
  );
}

export interface ReplayOptions {
  /** The costs to grade each idea with (the lab's harsh costs); the config's costs otherwise. */
  costsFor?: (p: Proposal, holdDays: number) => Costs;
  /** Which trend dial to replay: the live two-step (default) or the three-step under test. */
  dial?: 2 | 3;
}

export interface BacktestOptions {
  recipes: Recipe[];
  config: DeskConfig;
  provider: DailyBarsProvider;
  ledger: Ledger;
  symbols: string[];
  from: string;
  to?: string | undefined;
  tradesCsv?: string | undefined;
}

export async function backtest(opts: BacktestOptions): Promise<void> {
  const { config, recipes } = opts;
  console.log(
    `Backtest from ${opts.from} to ${opts.to ?? "the latest session"} on ${opts.symbols.join(", ")}`,
  );
  const { series, regimeBars } = await loadSeries(
    opts.provider,
    opts.symbols,
    recipes,
    config,
    opts.from,
    opts.to,
  );
  if (config.regime && regimeBars)
    console.log(
      `Trend dial: while ${config.regime.symbol} is in a downtrend under its ${config.regime.days}-day average, shorts go first and longs are cut to one a day at half size`,
    );
  const through =
    [...series.values()]
      .map((b) => b.at(-1)?.date ?? "")
      .sort()
      .at(-1) ?? opts.from;
  console.log(
    `Risk Desk: ${config.risk.riskPerTradePct}% risk of ${fmtMoney(config.account.size)}, at most ` +
      `${config.risk.maxAlertsPerDay} alerts a morning, slippage ${config.costs.slippageBps} bps a side, ` +
      `commission ${fmtMoney(config.costs.commissionPerShare)} a share with a ${fmtMoney(config.costs.commissionMinPerOrder ?? 0)} minimum an order\n`,
  );

  const rows: string[][] = [];
  const csv: string[] = [];
  for (const recipe of recipes) {
    const trades = replay(recipe, series, config, opts.from, opts.to, regimeBars);
    const worst = summarize(trades.map((t) => t.worst));
    const best = summarize(trades.map((t) => t.best));
    opts.ledger.addTrial({
      recipeId: recipe.id,
      genes: JSON.stringify(recipe.genes),
      kind: "backtest",
      dateFrom: opts.from,
      dateTo: through,
      symbols: opts.symbols.join(","),
      trades: worst.filled,
      avgR: worst.avgR,
      totalR: worst.totalR,
      avgRBest: best.avgR,
    });
    const tried = opts.ledger.trials().length;

    printSummary(`${recipe.name} (${recipe.status}, ${recipe.id})`, worst);
    console.log(
      `  if every unclear day went the trade's way: average ${fmtR(best.avgR)} a trade, win rate ${fmtPct(best.winRate)}`,
    );
    const years = [...groupBy(trades, (t) => t.worst.tradeDate.slice(0, 4))]
      .map(([year, group]) => `${year} ${fmtR(summarize(group.map((t) => t.worst)).avgR)}`)
      .join(", ");
    if (years) console.log(`  by year: ${years}`);
    const cost = costPerTrade(trades, config.costs);
    if (cost) console.log(`  ${costLine(cost, config.costs)}`);
    const seasons = seasonSplit(trades.map((t) => t.worst));
    if (seasons) console.log(`  by time of year: ${seasons}`);
    const moods = moodSplit(trades, config, regimeBars);
    if (moods) console.log(`  by market mood: ${moods}`);
    const variants = new Set(opts.ledger.trials().map((t) => t.genes)).size;
    const dsr = deflatedSharpe(
      trades.filter((t) => t.worst.fill !== null).map((t) => t.worst.r),
      variants,
    );
    if (dsr) console.log(`  ${dsrLine(dsr)}`);
    console.log("");
    rows.push([
      recipe.name,
      recipe.status,
      String(worst.filled),
      fmtPct(worst.winRate),
      fmtR(worst.avgR),
      fmtR(best.avgR),
      worst.totalR.toFixed(1),
    ]);
    for (const t of trades) {
      csv.push(
        [
          recipe.name,
          t.worst.tradeDate,
          t.proposal.symbol,
          t.proposal.side,
          t.proposal.entryLow,
          t.proposal.entryHigh,
          t.proposal.stop,
          t.proposal.target1,
          t.proposal.target2,
          t.shares,
          t.worst.status,
          t.worst.r,
          t.worst.pnl,
          t.best.status,
          t.best.r,
        ].join(","),
      );
    }
    if (recipe === recipes[recipes.length - 1]) {
      console.log(`Trial ledger: ${tried} backtests recorded so far, counting this run.\n`);
    }
  }

  table(["Recipe", "Status", "Trades", "Win %", "Avg R", "Best case", "Total R"], rows, 2);
  if (opts.tradesCsv) {
    const head =
      "recipe,trade_date,symbol,side,entry_low,entry_high,stop,target1,target2,shares,status,r,pnl,best_status,best_r";
    writeFileSync(opts.tradesCsv, `${[head, ...csv].join("\n")}\n`);
    console.log(`\nWrote ${csv.length} graded trades to ${opts.tradesCsv}`);
  }
  console.log(
    "\nRead with care: graded on daily bars, with the stop taken first whenever a day touched it; the watch" +
      "\nlist is today's (survivorship); and a backtest is not proof. Nothing goes live on a backtest alone.",
  );
}

/** Each symbol's daily bars, with enough history before `from` for every recipe, plus the regime symbol's. */
export async function loadSeries(
  provider: DailyBarsProvider,
  symbols: readonly string[],
  recipes: readonly Recipe[],
  config: DeskConfig,
  from: string,
  to?: string,
): Promise<{ series: Map<string, Bar[]>; regimeBars: Bar[] | null }> {
  const need = Math.max(...recipes.map(needOf), config.regime?.days ?? 0);
  const fetchStart = shiftDays(from, -(Math.ceil(need * 1.6) + 15));
  const series = new Map<string, Bar[]>();
  for (const symbol of symbols) {
    try {
      series.set(symbol, completedBars(await provider.dailyBars(symbol, fetchStart, to)));
    } catch (error) {
      if (!(error instanceof DataError)) throw error;
      console.error(`  ${symbol}: skipped (${error.message})`);
    }
  }
  let regimeBars: Bar[] | null = null;
  if (config.regime) {
    regimeBars = series.get(config.regime.symbol) ?? null;
    if (!regimeBars) {
      try {
        regimeBars = completedBars(await provider.dailyBars(config.regime.symbol, fetchStart, to));
      } catch (error) {
        if (!(error instanceof DataError)) throw error;
        console.error(`  ${config.regime.symbol}: no prices, so the market-mood rule is not replayed`);
      }
    }
  }
  return { series, regimeBars };
}

export function shiftDays(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** Results split by whether the regime symbol was above or below its average the day each plan was made. */
export function moodSplit(
  trades: readonly ReplayTrade[],
  config: DeskConfig,
  regimeBars: readonly Bar[] | null | undefined,
): string | null {
  const mood = config.regime;
  if (!mood || !regimeBars) return null;
  const groups = groupBy(
    trades,
    (t) => regimeOn(mood.symbol, regimeBars, mood.days, t.proposal.basedOn)?.trend ?? "unknown",
  );
  const label = {
    up: `${mood.symbol} above its ${mood.days}-day`,
    down: "below it",
    unknown: "too early to tell",
  };
  return (["up", "down", "unknown"] as const)
    .filter((k) => groups.has(k))
    .map((k) => {
      const s = summarize((groups.get(k) ?? []).map((t) => t.worst));
      return `${label[k]} ${s.filled} trades ${fmtR(s.avgR)}`;
    })
    .join(", ");
}

/** One plain line for the deflated Sharpe ratio. */
export function dsrLine(d: DeflatedSharpe): string {
  const verdict =
    d.probability >= 0.95 ? "strong" : d.probability >= 0.8 ? "promising, not proven" : "could be luck";
  return `deflated Sharpe: ${Math.round(d.probability * 100)}% chance the edge is real after ${d.trials} variant${d.trials === 1 ? "" : "s"} tried (${verdict}; per-trade Sharpe ${d.sharpe.toFixed(2)} vs ${d.luckBar.toFixed(2)} expected from luck)`;
}

const QUARTERS = ["Jan-Mar", "Apr-Jun", "Jul-Sep", "Oct-Dec"] as const;

/**
 * Average R by quarter of the calendar year, pooled across years (filled trades only), so a recipe that
 * only works in one season shows it: "Jan-Mar +0.21R (40), Apr-Jun -0.05R (38), ...". Null without trades.
 * A season with few trades is noise: read the count.
 */
export function seasonSplit(outcomes: readonly Outcome[]): string | null {
  const filled = outcomes.filter((o) => o.fill !== null);
  if (filled.length === 0) return null;
  return QUARTERS.flatMap((label, q) => {
    const rs = filled
      .filter((o) => Math.floor((Number(o.tradeDate.slice(5, 7)) - 1) / 3) === q)
      .map((o) => o.r);
    if (rs.length === 0) return [];
    const avg = rs.reduce((a, b) => a + b, 0) / rs.length;
    return [`${label} ${fmtR(avg)} (${rs.length})`];
  }).join(", ");
}
