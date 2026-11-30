import { writeFileSync } from "node:fs";
import { completedBars } from "../core/clock.ts";
import type { Ledger } from "../core/db.ts";
import { fmtMoney, fmtPct, fmtR, printSummary, table } from "../core/report.ts";
import type { Bar, DeskConfig, Outcome, Proposal, Recipe } from "../core/types.ts";
import { type DailyBarsProvider, DataError } from "../data/provider.ts";
import { gradeDay } from "../engine/grade.ts";
import { runSetup } from "../engine/setups.ts";
import { type DeskState, rule } from "../risk/riskDesk.ts";
import { groupBy, summarize } from "./stats.ts";

/**
 * Theo's lab, version 0: replays code rules day by day over past prices. Each day a recipe sees only
 * the bars before it, the Risk Desk applies its per-trade limits and the daily alert budget, and every
 * idea is graded with the same function as the live journal. Every run goes into the trial ledger.
 *
 * Not yet replayed: the daily and weekly stops and the drawdown halt (they depend on the order of
 * trades within a day, which daily bars cannot show). Walk-forward tests, the random-entry baseline
 * and the sealed vault arrive in step 3.
 */

export interface ReplayTrade {
  proposal: Proposal;
  shares: number;
  worst: Outcome;
  best: Outcome;
}

function freshState(config: DeskConfig): DeskState {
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

/** Replays one recipe. Pure: no network, no ledger. */
export function replay(
  recipe: Recipe,
  series: ReadonlyMap<string, readonly Bar[]>,
  config: DeskConfig,
  from: string,
  to?: string,
): ReplayTrade[] {
  // Each morning's ideas across the watch list, before the Risk Desk.
  const mornings = new Map<string, { proposal: Proposal; bar: Bar }[]>();
  for (const [symbol, bars] of series) {
    for (let i = 1; i < bars.length; i++) {
      const day = bars[i] as Bar;
      if (day.date < from || (to && day.date > to)) continue;
      const idea = runSetup(symbol, bars.slice(0, i), recipe);
      if (!idea) continue;
      const proposal: Proposal = { ...idea, id: `${idea.basedOn}:${symbol}:${recipe.id}`, runId: "replay" };
      const list = mornings.get(day.date) ?? [];
      list.push({ proposal, bar: day });
      mornings.set(day.date, list);
    }
  }
  const trades: ReplayTrade[] = [];
  for (const date of [...mornings.keys()].sort()) {
    const state = freshState(config);
    const ideas = (mornings.get(date) ?? []).sort((a, b) => b.proposal.score - a.proposal.score);
    for (const { proposal, bar } of ideas) {
      const ruling = rule(proposal, state, config);
      if (!ruling.approved) continue;
      state.alertsToday++;
      (state.symbolsToday as Set<string>).add(proposal.symbol);
      const plan = { ...proposal, shares: ruling.shares };
      trades.push({
        proposal,
        shares: ruling.shares,
        worst: gradeDay(proposal.id, plan, bar, config.costs, "worst"),
        best: gradeDay(proposal.id, plan, bar, config.costs, "best"),
      });
    }
  }
  return trades;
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
  const need = Math.max(
    ...recipes.map((r) => Math.max(r.genes.trendSlow, r.genes.atrPeriod + 1, r.genes.breakoutLookback, 20)),
  );
  const fetchStart = shiftDays(opts.from, -(Math.ceil(need * 1.6) + 15));

  console.log(
    `Backtest from ${opts.from} to ${opts.to ?? "the latest session"} on ${opts.symbols.join(", ")}`,
  );
  const series = new Map<string, Bar[]>();
  for (const symbol of opts.symbols) {
    try {
      series.set(symbol, completedBars(await opts.provider.dailyBars(symbol, fetchStart, opts.to)));
    } catch (error) {
      if (!(error instanceof DataError)) throw error;
      console.error(`  ${symbol}: skipped (${error.message})`);
    }
  }
  const through =
    [...series.values()]
      .map((b) => b.at(-1)?.date ?? "")
      .sort()
      .at(-1) ?? opts.from;
  console.log(
    `Risk Desk: ${config.risk.riskPerTradePct}% risk of ${fmtMoney(config.account.size)}, at most ` +
      `${config.risk.maxAlertsPerDay} alerts a morning, slippage ${config.costs.slippageBps} bps a side\n`,
  );

  const rows: string[][] = [];
  const csv: string[] = [];
  for (const recipe of recipes) {
    const trades = replay(recipe, series, config, opts.from, opts.to);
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

export function shiftDays(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}
