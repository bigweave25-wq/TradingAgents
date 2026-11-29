import { writeFileSync } from "node:fs";
import { completedBars } from "./market.ts";
import { fmtMoney, printSummary, table } from "./report.ts";
import { simulateDay } from "./simulate.ts";
import { type Graded, groupBy, summarize } from "./stats.ts";
import { findSetup, type Plan } from "./strategy.ts";
import { DataError, dailyBars } from "./tauric.ts";
import type { Bar, Outcome, Settings } from "./types.ts";

export interface BacktestOptions {
  symbols: string[];
  settings: Settings;
  from?: string | undefined;
  to?: string | undefined;
  years: number;
  tradesCsv?: string | undefined;
}

export interface BacktestTrade extends Graded {
  plan: Plan;
  outcome: Outcome;
  /** The same alert graded as if every ambiguous move on the day went the trade's way. */
  best: Outcome;
}

/**
 * Replays the scanner day by day. For each trading day it plans from the bars before that day only,
 * keeps the morning's strongest `maxAlerts` alerts across the watch list as the live scan does, and
 * grades each against that day's bar with the same rules as the journal.
 */
export function replay(series: ReadonlyMap<string, readonly Bar[]>, s: Settings, from: string, to?: string) {
  const candidates: BacktestTrade[] = [];
  for (const [symbol, bars] of series) {
    for (let i = 1; i < bars.length; i++) {
      const day = bars[i] as Bar;
      if (day.date < from || (to && day.date > to)) continue;
      const plan = findSetup(symbol, bars.slice(0, i), s);
      if (!plan) continue;
      candidates.push({
        symbol,
        side: plan.side,
        setup: plan.setup,
        plan,
        outcome: simulateDay(plan, day, s),
        best: simulateDay(plan, day, s, "best"),
      });
    }
  }
  const trades: BacktestTrade[] = [];
  for (const [, morning] of groupBy(candidates, (t) => t.outcome.tradeDate)) {
    morning.sort((a, b) => b.plan.score - a.plan.score);
    trades.push(...morning.slice(0, s.maxAlerts));
  }
  return trades.sort(
    (a, b) => a.outcome.tradeDate.localeCompare(b.outcome.tradeDate) || a.symbol.localeCompare(b.symbol),
  );
}

export async function backtest(opts: BacktestOptions): Promise<void> {
  const s = opts.settings;
  const from =
    opts.from ?? shiftDays(new Date().toISOString().slice(0, 10), -Math.round(opts.years * 365.25));
  // Enough calendar days before `from` for the slowest indicator to warm up.
  const warmup = Math.ceil(Math.max(s.trendSlow, s.atrPeriod + 1, s.breakoutLookback, 20) * 1.6) + 15;
  const fetchStart = shiftDays(from, -warmup);

  console.log(`Backtest from ${from} to ${opts.to ?? "the latest session"}: ${opts.symbols.join(", ")}`);
  const series = new Map<string, Bar[]>();
  for (const symbol of opts.symbols) {
    try {
      series.set(symbol, completedBars(await dailyBars(symbol, fetchStart, opts.to)));
    } catch (error) {
      if (!(error instanceof DataError)) throw error;
      console.error(`  ${symbol}: skipped (${error.message})`);
    }
  }
  const trades = replay(series, s, from, opts.to);
  const last = [...series.values()]
    .map((b) => b.at(-1)?.date ?? "")
    .sort()
    .at(-1);
  const sessions = new Set(
    [...series.values()].flatMap((b) => b.filter((x) => x.date >= from).map((x) => x.date)),
  );
  console.log(
    `${sessions.size} sessions through ${last}; settings: stop ${s.stopAtr} ATR, target ${s.targetR}R, ` +
      `${s.riskPerTradePct}% risk of ${fmtMoney(s.accountSize)}, slippage ${s.slippageBps} bps, ` +
      `up to ${s.maxAlerts} alerts a morning\n`,
  );

  if (trades.length === 0) {
    console.log("The scanner would have given no alerts in this period.");
    return;
  }

  printSummary("All alerts (ambiguous days graded against the trade)", summarize(trades));
  const best = summarize(trades.map((t) => ({ ...t, outcome: t.best })));
  console.log(
    `\nUpper bound, if every ambiguous day went the trade's way:\n` +
      `  win rate ${best.winRate === null ? "n/a" : `${(best.winRate * 100).toFixed(1)}%`}, ` +
      `average ${best.avgR === null ? "n/a" : best.avgR.toFixed(2)}R a trade, total ${best.totalR.toFixed(1)}R, ` +
      `paper P&L ${fmtMoney(best.pnl)}\n` +
      `  The truth lies between the two; the closer they are, the more the daily bars settle it.`,
  );

  console.log("\nBy setup");
  for (const [key, group] of groupBy(trades, (t) => `${t.setup} ${t.side}`)) {
    console.log("");
    printSummary(`  ${key}`, summarize(group));
  }

  console.log("\nBy symbol\n");
  const rows = [...groupBy(trades, (t) => t.symbol)].map(([symbol, group]) => {
    const r = summarize(group);
    return [
      symbol,
      String(r.alerts),
      String(r.filled),
      r.winRate === null ? "n/a" : `${(r.winRate * 100).toFixed(0)}%`,
      r.avgR === null ? "n/a" : r.avgR.toFixed(2),
      r.totalR.toFixed(1),
      fmtMoney(r.pnl),
    ];
  });
  rows.sort((a, b) => Number(b[5]) - Number(a[5]));
  table(["Symbol", "Alerts", "Filled", "Win %", "Avg R", "Total R", "Paper P&L"], rows);

  console.log("\nBy year\n");
  table(
    ["Year", "Alerts", "Filled", "Win %", "Avg R", "Total R", "Paper P&L"],
    [...groupBy(trades, (t) => t.outcome.tradeDate.slice(0, 4))].map(([year, group]) => {
      const r = summarize(group);
      return [
        year,
        String(r.alerts),
        String(r.filled),
        r.winRate === null ? "n/a" : `${(r.winRate * 100).toFixed(0)}%`,
        r.avgR === null ? "n/a" : r.avgR.toFixed(2),
        r.totalR.toFixed(1),
        fmtMoney(r.pnl),
      ];
    }),
  );

  if (opts.tradesCsv) {
    writeFileSync(opts.tradesCsv, toCsv(trades));
    console.log(`\nWrote ${trades.length} graded alerts to ${opts.tradesCsv}`);
  }

  console.log(
    "\nRead with care: graded on daily bars, so when a day touched both the stop and the target it counts as" +
      "\na loss; prices are split and dividend adjusted; and the watch list is today's, which flatters the" +
      "\npast (survivorship). Past results do not predict future ones.",
  );
}

function toCsv(trades: readonly BacktestTrade[]): string {
  const head =
    "trade_date,symbol,side,setup,based_on,entry,stop,target,shares,score,status,fill,exit,r,pnl,best_status,best_r";
  const lines = trades.map((t) =>
    [
      t.outcome.tradeDate,
      t.symbol,
      t.side,
      t.setup,
      t.plan.basedOn,
      t.plan.entry,
      t.plan.stop,
      t.plan.target,
      t.plan.shares,
      t.plan.score,
      t.outcome.status,
      t.outcome.fill ?? "",
      t.outcome.exit ?? "",
      t.outcome.r,
      t.outcome.pnl,
      t.best.status,
      t.best.r,
    ].join(","),
  );
  return `${[head, ...lines].join("\n")}\n`;
}

function shiftDays(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}
