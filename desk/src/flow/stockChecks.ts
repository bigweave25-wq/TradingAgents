// Answers the owner's /ask questions and checks the watch list, once per desk run (the morning scan,
// the 15-minute scans and the tap check). A watched stock whose score moved WATCH.moveBy points since
// its last check gets a ping, inside the daily alert limit. No ping while the kill switch or the drawdown
// halt is on; from 8:00 PM to 6:00 AM desk time a ping waits for the morning list. Paper only: nothing
// here can trade.
import { sessionTradedOn, wallClock } from "../core/calendar.ts";
import { completedBars, newYorkNow } from "../core/clock.ts";
import type { Ledger } from "../core/db.ts";
import type { Bar, DeskConfig, Recipe } from "../core/types.ts";
import { loadCatalysts } from "../data/catalysts.ts";
import { daysToReport } from "../data/earnings.ts";
import { checkText, type StockCheck, stockCheck } from "../report/stockCheck.ts";
import { shortsOff } from "../risk/riskDesk.ts";
import { deskState, phoneStop } from "./state.ts";
import {
  askQueue,
  clearAsk,
  countWatchPing,
  holdQuietPing,
  isQuietTime,
  lastScores,
  saveAnswer,
  setLastScore,
  WATCH,
  watchList,
  watchPingsOn,
} from "./watchList.ts";

export interface CheckRun {
  answered: string[];
  failed: string[];
  pinged: string[];
  /** Watch moves held back by the daily limit. */
  held: string[];
  /** Watch moves found in quiet hours, kept for the morning list. */
  quiet: string[];
  /** Watch moves not sent because the kill switch or the drawdown halt is on. */
  stopped: string[];
}

export interface CheckOpts {
  ledger: Ledger;
  config: DeskConfig;
  recipes: readonly Recipe[];
  /** Daily bars for a stock (finished sessions are kept). */
  bars: (symbol: string) => Promise<Bar[]>;
  /** Sends one Telegram message; null when the bot isn't set up (answers are still kept for the app). */
  send: ((text: string) => Promise<void>) | null;
  now?: Date;
  /** Data folder for the catalysts file, for tests. */
  catalystsPath?: string;
}

/** One stock's check with the news the desk knows about it. */
export async function checkOne(opts: CheckOpts, symbol: string): Promise<StockCheck | string> {
  const now = opts.now ?? new Date();
  const today = newYorkNow(now).date;
  let bars: Bar[];
  try {
    bars = completedBars(await opts.bars(symbol), now);
  } catch (error) {
    return `no prices for ${symbol} (${(error as Error).message})`;
  }
  const champions = opts.recipes.filter((r) => r.status === "champion" && r.agent === "rico");
  const catalysts = loadCatalysts(today, opts.catalystsPath);
  // With shorts off, a short champion's setup is not shown as a plan to act on.
  const check = stockCheck(
    symbol,
    bars,
    champions,
    {
      earningsInDays: daysToReport(opts.ledger, symbol, today, now),
      insiders: catalysts?.symbols[symbol]?.insiders ?? null,
    },
    shortsOff(opts.config),
  );
  return check ?? `${symbol} has too little price history to check (it needs about three months)`;
}

export async function runStockChecks(opts: CheckOpts): Promise<CheckRun> {
  const { ledger, config } = opts;
  const now = opts.now ?? new Date();
  const today = newYorkNow(now).date;
  const run: CheckRun = { answered: [], failed: [], pinged: [], held: [], quiet: [], stopped: [] };
  const asks = askQueue(ledger);
  const watched = watchList(ledger);
  if (asks.length === 0 && watched.length === 0) return run;
  const checks = new Map<string, StockCheck | string>();
  for (const s of new Set([...asks, ...watched])) checks.set(s, await checkOne(opts, s));

  for (const symbol of asks) {
    const c = checks.get(symbol) as StockCheck | string;
    if (typeof c === "string") {
      run.failed.push(c);
      if (opts.send) await opts.send(`I couldn't check ${symbol}: ${c}.`).catch(() => undefined);
      clearAsk(ledger, symbol);
      continue;
    }
    saveAnswer(ledger, c);
    // Kept in the queue if the send fails, so the next run tries again.
    if (opts.send) {
      try {
        await opts.send(checkText(c));
      } catch {
        continue;
      }
    }
    clearAsk(ledger, symbol);
    run.answered.push(symbol);
  }

  const last = lastScores(ledger);
  for (const symbol of watched) {
    const c = checks.get(symbol);
    // Watched stocks show on the app's watch list, not among the /ask answers, so asks aren't crowded out.
    if (!c || typeof c === "string") continue;
    const before = last[symbol];
    const moved = before === undefined ? 0 : c.score - before;
    if (Math.abs(moved) < WATCH.moveBy || !opts.send) {
      // A small move, or the first check: remember the score and wait for a bigger move from here.
      if (before === undefined || !opts.send) setLastScore(ledger, symbol, c.score);
      continue;
    }
    if (phoneStop(ledger)) {
      // Not sent, and the score kept as it was: after "resume", a move that still stands pings then.
      run.stopped.push(symbol);
      continue;
    }
    const dir = moved > 0 ? "up" : "down";
    const head = `👀 WATCH LIST: ${symbol} score ${dir} ${Math.abs(moved).toFixed(2)}, from ${(before as number).toFixed(2)} to ${c.score.toFixed(2)}`;
    if (isQuietTime(wallClock(now, config.timezone))) {
      holdQuietPing(ledger, symbol, head.replace(/^👀 WATCH LIST: /, ""));
      setLastScore(ledger, symbol, c.score);
      run.quiet.push(symbol);
      continue;
    }
    // Today's real alerts count too: they are filed under the session they were planned from.
    const used = deskState(ledger, config, sessionTradedOn(today), now).alertsToday;
    if (watchPingsOn(ledger, today) >= WATCH.maxPerDay || used >= config.risk.maxAlertsPerDay) {
      run.held.push(symbol);
      continue;
    }
    const text = [head, checkText(c)].join("\n");
    try {
      await opts.send(text);
    } catch {
      continue;
    }
    setLastScore(ledger, symbol, c.score);
    countWatchPing(ledger, today);
    run.pinged.push(symbol);
  }
  return run;
}
