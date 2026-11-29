#!/usr/bin/env node
// Day trading scanner: morning alerts with entry, target and stop, a paper trading journal, and a backtest.
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { alertKey, readJournal, writeJournal } from "./journal.ts";
import { completedBars } from "./market.ts";
import { fmtMoney, fmtR, printSummary, table } from "./report.ts";
import { simulateDay } from "./simulate.ts";
import { groupBy, summarize } from "./stats.ts";
import { findSetup, type Plan } from "./strategy.ts";
import { DataError, dailyBars } from "./tauric.ts";
import {
  type Alert,
  type Bar,
  DEFAULT_SETTINGS,
  type JournalEntry,
  type Settings,
  type Watchlist,
} from "./types.ts";

const ROOT = resolve(import.meta.dirname, "..");

const USAGE = `Usage: node scanner/src/cli.ts <command> [options]

Commands:
  scan       grade earlier alerts, then scan the watch list for today's alerts and log them
  review     grade logged alerts whose session has traded
  journal    show the paper trading journal and its results
  backtest   replay the scanner over past prices and grade every alert it would have given

Options:
  --watchlist <file>   watch list and settings (default scanner/watchlist.json)
  --journal <file>     journal file (default scanner/data/journal.jsonl)
  --no-log             scan: print alerts without logging them
  --from <YYYY-MM-DD>  backtest: first trading day (default: --years back from today)
  --to <YYYY-MM-DD>    backtest: last trading day (default: latest)
  --years <n>          backtest: years of history when --from is not given (default 2)
  --trades <file>      backtest: also write every graded alert to this CSV file
  --symbols <A,B,...>  scan/backtest: use these symbols instead of the watch list's

Needs TAURIC_API_KEY in the environment.`;

async function main(): Promise<number> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      watchlist: { type: "string" },
      journal: { type: "string" },
      "no-log": { type: "boolean" },
      from: { type: "string" },
      to: { type: "string" },
      years: { type: "string" },
      trades: { type: "string" },
      symbols: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });
  const command = positionals[0];
  if (values.help || !command) {
    console.log(USAGE);
    return command || values.help ? 0 : 2;
  }

  const { symbols: listed, settings } = loadWatchlist(values.watchlist ?? join(ROOT, "watchlist.json"));
  const symbols = values.symbols ? values.symbols.split(",").map((x) => x.trim().toUpperCase()) : listed;
  const journalPath = values.journal ?? join(ROOT, "data", "journal.jsonl");

  switch (command) {
    case "scan":
      await review(journalPath, settings);
      await scan(symbols, settings, journalPath, !values["no-log"]);
      return 0;
    case "review":
      await review(journalPath, settings);
      return 0;
    case "journal":
      showJournal(journalPath);
      return 0;
    case "backtest": {
      const { backtest } = await import("./backtest.ts");
      const years = Number(values.years ?? 2);
      if (!Number.isFinite(years) || years <= 0) throw new UsageError("--years must be a positive number");
      await backtest({
        symbols,
        settings,
        from: values.from,
        to: values.to,
        years,
        tradesCsv: values.trades,
      });
      return 0;
    }
    default:
      throw new UsageError(`unknown command "${command}"\n\n${USAGE}`);
  }
}

class UsageError extends Error {}

function loadWatchlist(path: string): { symbols: string[]; settings: Settings } {
  let list: Watchlist;
  try {
    list = JSON.parse(readFileSync(path, "utf8")) as Watchlist;
  } catch (error) {
    throw new UsageError(`could not read the watch list ${path}: ${(error as Error).message}`);
  }
  if (!Array.isArray(list.symbols) || list.symbols.length === 0) {
    throw new UsageError(`${path} needs a non-empty "symbols" list`);
  }
  const settings = { ...DEFAULT_SETTINGS, ...list.settings };
  for (const [key, value] of Object.entries(settings)) {
    if (key !== "sides" && (typeof value !== "number" || !Number.isFinite(value))) {
      throw new UsageError(`${path}: setting "${key}" must be a number`);
    }
  }
  return { symbols: list.symbols.map((s) => s.toUpperCase()), settings };
}

/** Fetches each symbol's bars, reporting failures and carrying on. */
async function barsFor(
  symbols: readonly string[],
  start?: string,
  end?: string,
): Promise<Map<string, Bar[]>> {
  const out = new Map<string, Bar[]>();
  for (const symbol of symbols) {
    try {
      out.set(symbol, completedBars(await dailyBars(symbol, start, end)));
    } catch (error) {
      if (!(error instanceof DataError)) throw error;
      console.error(`  ${symbol}: skipped (${error.message})`);
    }
  }
  return out;
}

async function scan(symbols: string[], settings: Settings, journalPath: string, log: boolean): Promise<void> {
  console.log(`Scanning ${symbols.length} symbols: ${symbols.join(", ")}`);
  const bars = await barsFor(symbols);
  const plans: Plan[] = [];
  for (const [symbol, series] of bars) {
    const plan = findSetup(symbol, series, settings);
    if (plan) plans.push(plan);
  }
  plans.sort((a, b) => b.score - a.score);
  const top = plans.slice(0, settings.maxAlerts);
  const basedOn = [...bars.values()]
    .map((b) => b.at(-1)?.date ?? "")
    .sort()
    .at(-1);

  if (top.length === 0) {
    console.log(`\nNo setups for the session after ${basedOn ?? "the latest close"}.`);
    return;
  }
  console.log(`\nAlerts for the session after ${basedOn} (day trades: flat by the close)\n`);
  printAlerts(top, settings);
  if (plans.length > top.length)
    console.log(`\n(${plans.length - top.length} weaker setups not shown: maxAlerts)`);

  if (!log) return;
  const journal = readJournal(journalPath);
  const known = new Set(journal.map((e) => alertKey(e.alert)));
  const createdAt = new Date().toISOString();
  let added = 0;
  for (const plan of top) {
    if (known.has(alertKey(plan))) continue;
    const alert: Alert = { id: `${plan.basedOn}-${plan.symbol}-${plan.side}`, createdAt, ...plan };
    journal.push({ alert, outcome: null });
    added++;
  }
  writeJournal(journalPath, journal);
  console.log(
    `\nLogged ${added} new alert${added === 1 ? "" : "s"} to ${journalPath}` +
      (added < top.length ? ` (${top.length - added} already logged)` : ""),
  );
}

/** Grades every open alert whose next session has finished. */
async function review(journalPath: string, settings: Settings): Promise<void> {
  const journal = readJournal(journalPath);
  const open = journal.filter((e) => e.outcome === null);
  if (open.length === 0) return;
  const bySymbol = groupBy(open, (e) => e.alert.symbol);
  const earliest = open.map((e) => e.alert.basedOn).sort()[0];
  const bars = await barsFor([...bySymbol.keys()], earliest);
  let graded = 0;
  for (const entry of open) {
    const next = bars.get(entry.alert.symbol)?.find((b) => b.date > entry.alert.basedOn);
    if (!next) continue;
    entry.outcome = simulateDay(entry.alert, next, settings);
    graded++;
  }
  writeJournal(journalPath, journal);
  if (graded) {
    console.log(`Graded ${graded} earlier alert${graded === 1 ? "" : "s"}:`);
    for (const e of open.filter((x) => x.outcome)) console.log(`  ${describeOutcome(e)}`);
    console.log("");
  }
}

function showJournal(journalPath: string): void {
  const journal = readJournal(journalPath);
  if (journal.length === 0) {
    console.log(`The journal ${journalPath} is empty. Run "scan" to log alerts.`);
    return;
  }
  console.log(`Paper trading journal: ${journalPath}\n`);
  for (const e of journal) {
    console.log(e.outcome ? describeOutcome(e) : `${alertLine(e.alert)}  [open: grades after the session]`);
  }
  const graded = journal.filter((e) => e.outcome) as (JournalEntry & {
    outcome: NonNullable<JournalEntry["outcome"]>;
  })[];
  if (graded.length) {
    console.log("");
    printSummary("Results", summarize(graded.map((e) => ({ ...e.alert, outcome: e.outcome }))));
  }
}

function alertLine(a: Alert): string {
  return `${a.basedOn}+1 ${a.symbol.padEnd(6)} ${a.side.padEnd(5)} entry ${a.entry} stop ${a.stop} target ${a.target} x${a.shares}`;
}

function describeOutcome(e: JournalEntry): string {
  const o = e.outcome;
  if (!o) return alertLine(e.alert);
  const what: Record<typeof o.status, string> = {
    no_fill: "not filled",
    gap_skip: "skipped: opened past the target",
    target: "target hit",
    stop: "stopped out",
    close: "closed at the close",
  };
  const money = o.fill === null ? "" : `  fill ${o.fill} exit ${o.exit}  ${fmtR(o.r)}  ${fmtMoney(o.pnl)}`;
  return `${o.tradeDate} ${e.alert.symbol.padEnd(6)} ${e.alert.side.padEnd(5)} ${what[o.status]}${money}`;
}

function printAlerts(plans: readonly Plan[], s: Settings): void {
  const rows = plans.map((p) => {
    const risk = Math.abs(p.entry - p.stop);
    return [
      p.symbol,
      p.side.toUpperCase(),
      p.setup,
      p.entry.toFixed(2),
      p.stop.toFixed(2),
      p.target.toFixed(2),
      `${s.targetR}:1`,
      String(p.shares),
      fmtMoney(-risk * p.shares).replace("-", ""),
    ];
  });
  table(["Symbol", "Side", "Setup", "Entry", "Stop", "Target", "R:R", "Shares", "Risk $"], rows);
  console.log("");
  for (const p of plans) {
    const order = p.side === "long" ? `buy stop at ${p.entry}` : `sell short stop at ${p.entry}`;
    console.log(`${p.symbol}: ${order}; ${p.reason}`);
  }
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    console.error(`Error: ${(error as Error).message}`);
    process.exitCode = error instanceof UsageError ? 2 : 1;
  },
);
