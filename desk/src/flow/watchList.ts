// The owner's /ask queue, watch list and the latest stock-check answers, kept in the ledger's state.
// Kept apart from the runner (flow/stockChecks.ts) so the Risk Desk's daily count can read the watch
// pings sent today without an import loop.
import type { Ledger } from "../core/db.ts";
import type { StockCheck } from "../report/stockCheck.ts";

export const WATCH = {
  /** A watched stock's score has to move this many points since the last check to send a ping. */
  moveBy: 1.5,
  /** Pings a day at most. They count toward the daily alert limit too. */
  maxPerDay: 2,
  /** Stocks on the watch list at most. */
  maxSymbols: 20,
  /** Answers kept for the app. */
  keepAnswers: 10,
  /** /ask questions waiting at most. */
  maxQueue: 10,
} as const;

const QUEUE = "ask:queue";
const ANSWERS = "ask:answers";
const LIST = "watch:list";
const LAST = "watch:last";
const sentKey = (date: string) => `watch:sent:${date}`;

function readJson<T>(ledger: Ledger, key: string, fallback: T): T {
  const raw = ledger.getState(key);
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}
const writeJson = (ledger: Ledger, key: string, value: unknown) =>
  ledger.setState(key, JSON.stringify(value));

/** "tsla", "$TSLA", "brk.b", "btc/usd": a ticker as the desk writes it, or null when it can't be one. */
export function parseTicker(text: string): string | null {
  const t = text.trim().replace(/^\$/, "").toUpperCase();
  if (/^[A-Z]{1,5}([.-][A-Z]{1,2})?$/.test(t)) return t.replace("-", ".");
  if (/^[A-Z]{2,6}\/(USD|USDT|USDC)$/.test(t)) return t;
  return null;
}

export const askQueue = (ledger: Ledger): string[] => readJson<string[]>(ledger, QUEUE, []);

/** Adds a stock to the /ask queue. False when the queue is full. */
export function queueAsk(ledger: Ledger, symbol: string): boolean {
  const q = askQueue(ledger);
  if (q.includes(symbol)) return true;
  if (q.length >= WATCH.maxQueue) return false;
  writeJson(ledger, QUEUE, [...q, symbol]);
  return true;
}

export function clearAsk(ledger: Ledger, symbol: string): void {
  writeJson(
    ledger,
    QUEUE,
    askQueue(ledger).filter((s) => s !== symbol),
  );
}

export const answers = (ledger: Ledger): StockCheck[] => readJson<StockCheck[]>(ledger, ANSWERS, []);

/** Keeps the newest answer per stock, newest first. */
export function saveAnswer(ledger: Ledger, check: StockCheck): void {
  writeJson(
    ledger,
    ANSWERS,
    [check, ...answers(ledger).filter((a) => a.symbol !== check.symbol)].slice(0, WATCH.keepAnswers),
  );
}

export const watchList = (ledger: Ledger): string[] => readJson<string[]>(ledger, LIST, []);

/** Adds stocks; returns the ones added and whether the list ran out of room. */
export function watch(ledger: Ledger, symbols: readonly string[]): { added: string[]; full: boolean } {
  const list = watchList(ledger);
  const added: string[] = [];
  let full = false;
  for (const s of symbols) {
    if (list.includes(s)) continue;
    if (list.length >= WATCH.maxSymbols) {
      full = true;
      break;
    }
    list.push(s);
    added.push(s);
  }
  writeJson(ledger, LIST, list);
  return { added, full };
}

export function unwatch(ledger: Ledger, symbol: string): boolean {
  const list = watchList(ledger);
  if (!list.includes(symbol)) return false;
  writeJson(
    ledger,
    LIST,
    list.filter((s) => s !== symbol),
  );
  const last = lastScores(ledger);
  delete last[symbol];
  writeJson(ledger, LAST, last);
  return true;
}

/** Each watched stock's score at its last check. */
export const lastScores = (ledger: Ledger): Record<string, number> =>
  readJson<Record<string, number>>(ledger, LAST, {});

export function setLastScore(ledger: Ledger, symbol: string, score: number): void {
  writeJson(ledger, LAST, { ...lastScores(ledger), [symbol]: score });
}

/** Watch pings sent on a New York date: they count toward the daily alert limit (flow/state.ts). */
export const watchPingsOn = (ledger: Ledger, date: string): number =>
  Number(ledger.getState(sentKey(date)) ?? 0) || 0;

export function countWatchPing(ledger: Ledger, date: string): void {
  ledger.setState(sentKey(date), String(watchPingsOn(ledger, date) + 1));
}

/**
 * Quiet hours for watch pings, in the desk's time zone: from 8:00 PM to 6:00 AM a ping waits for the
 * morning list instead of waking you.
 */
export const QUIET_HOURS = { from: "20:00", to: "06:00" } as const;

const QUIET = "watch:quiet";

/** True when `hhmm` (desk time, "HH:MM") falls in quiet hours. */
export const isQuietTime = (hhmm: string): boolean => hhmm >= QUIET_HOURS.from || hhmm < QUIET_HOURS.to;

/** Watch moves found in quiet hours, one line each, waiting for the morning list. */
export const quietPings = (ledger: Ledger): string[] =>
  Object.values(readJson<Record<string, string>>(ledger, QUIET, {}));

/** Keeps a quiet-hours watch move for the morning list; a later move of the same stock replaces it. */
export function holdQuietPing(ledger: Ledger, symbol: string, line: string): void {
  writeJson(ledger, QUIET, { ...readJson<Record<string, string>>(ledger, QUIET, {}), [symbol]: line });
}

/** The waiting quiet-hours moves, cleared: call once they are on the phone (or dropped by a stop). */
export function takeQuietPings(ledger: Ledger): string[] {
  const lines = quietPings(ledger);
  if (lines.length) ledger.setState(QUIET, "{}");
  return lines;
}
