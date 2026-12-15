import { addDays, nextTradingDay } from "../core/calendar.ts";
import { newYorkNow } from "../core/clock.ts";
import type { Ledger } from "../core/db.ts";
import { earningsFetch } from "../core/guard.ts";

/**
 * The earnings blackout: no new stock idea on a session a company reports around. A report before the
 * open, or after the previous close, can gap a stock straight through its stop. The calendar is Alpha
 * Vantage's free one, read once a New York day with the ALPHAVANTAGE_API_KEY secret. Without the key, or
 * if the call fails, the desk keeps running without the check and says so on the dashboard.
 */
export const EARNINGS_URL = "https://www.alphavantage.co/query";

/** Days ahead kept from the calendar: plenty for the next session, small enough to store. */
const WINDOW_DAYS = 21;
/** A calendar older than this is not trusted. */
const STALE_DAYS = 4;
/** After a failed call, wait this long before trying again (the free key allows 25 calls a day). */
const RETRY_MS = 60 * 60_000;

const CALENDAR = "earnings:calendar";
const STATUS = "earnings:status";
const TRIED = "earnings:tried";

export type ReportTime = "pre-market" | "post-market" | "";

export interface Report {
  date: string;
  /** When in the day, if Alpha Vantage says; blank when unknown. */
  time: ReportTime;
}

export interface StoredCalendar {
  /** The New York date it was fetched. */
  fetchedOn: string;
  reports: [symbol: string, date: string, time: ReportTime][];
}

export class EarningsError extends Error {}

/** Parses the calendar CSV. Throws on anything else (Alpha Vantage answers limits and errors in JSON). */
export function parseCalendar(text: string): Map<string, Report[]> {
  const lines = text.trim().split(/\r?\n/);
  const head = (lines[0] ?? "").split(",").map((h) => h.trim());
  const col = (name: string) => head.indexOf(name);
  const [iSym, iDate, iTime] = [col("symbol"), col("reportDate"), col("timeOfTheDay")];
  if (iSym < 0 || iDate < 0) {
    const note = text.trim().startsWith("{")
      ? "Alpha Vantage refused the request (limit or key)"
      : "not a calendar";
    throw new EarningsError(note);
  }
  const out = new Map<string, Report[]>();
  for (const line of lines.slice(1)) {
    const cells = line.split(",");
    const symbol = cells[iSym]?.trim().toUpperCase() ?? "";
    const date = cells[iDate]?.trim() ?? "";
    if (!symbol || !/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;
    const raw = iTime >= 0 ? (cells[iTime]?.trim().toLowerCase() ?? "") : "";
    const time: ReportTime = raw === "pre-market" || raw === "post-market" ? raw : "";
    const list = out.get(symbol) ?? [];
    list.push({ date, time });
    out.set(symbol, list);
  }
  return out;
}

/**
 * Why a stock is blacked out for a plan made on `basedOn` and traded on `tradeDay`, or null. Blacked
 * out: a report on the trade day (unless after its close), or after the close the plan was made on.
 * Unknown timing counts as both, to be safe.
 */
export function blackout(
  reports: readonly Report[] | undefined,
  basedOn: string,
  tradeDay: string,
): string | null {
  for (const r of reports ?? []) {
    if (r.date === tradeDay && r.time !== "post-market")
      return `reports earnings ${r.time === "pre-market" ? "before the open " : ""}on ${tradeDay}`;
    if (r.date === basedOn && r.time !== "pre-market")
      return `reports earnings ${r.time === "post-market" ? "after the close " : ""}on ${basedOn}`;
  }
  return null;
}

export interface EarningsStatus {
  on: boolean;
  /** One line for the dashboard and the run log. Never holds the key. */
  note: string;
}

/**
 * Fetches the calendar once a New York day and keeps the next three weeks in the ledger. Without a
 * key, or on a failure, it records why and leaves the desk running.
 */
export async function refreshEarnings(
  ledger: Ledger,
  opts: { key: string | undefined; get?: (url: string) => Promise<Response>; now?: Date },
): Promise<EarningsStatus> {
  const now = opts.now ?? new Date();
  const today = newYorkNow(now).date;
  const set = (s: EarningsStatus) => {
    ledger.setState(STATUS, JSON.stringify(s));
    return s;
  };
  if (!opts.key) return set({ on: false, note: "off: no ALPHAVANTAGE_API_KEY secret" });
  const stored = storedCalendar(ledger);
  if (stored?.fetchedOn === today) return earningsStatus(ledger, now);
  const tried = Number(ledger.getState(TRIED) ?? 0);
  if (now.getTime() - tried < RETRY_MS) return earningsStatus(ledger, now);
  ledger.setState(TRIED, String(now.getTime()));

  const url = `${EARNINGS_URL}?function=EARNINGS_CALENDAR&horizon=3month&apikey=${encodeURIComponent(opts.key)}`;
  try {
    const res = await (opts.get ?? earningsFetch)(url);
    if (!res.ok) throw new EarningsError(`Alpha Vantage answered ${res.status}`);
    const calendar = parseCalendar(await res.text());
    const last = addDays(today, WINDOW_DAYS);
    const reports: StoredCalendar["reports"] = [];
    for (const [symbol, list] of calendar)
      for (const r of list)
        if (r.date >= addDays(today, -3) && r.date <= last) reports.push([symbol, r.date, r.time]);
    ledger.setState(CALENDAR, JSON.stringify({ fetchedOn: today, reports } satisfies StoredCalendar));
    return set({ on: true, note: `on: calendar of ${today}, ${reports.length} reports in the next 3 weeks` });
  } catch (error) {
    // Only our own wording: a raw error could echo the request, and the request holds the key.
    const why = error instanceof EarningsError ? error.message : "Alpha Vantage unreachable";
    const usable = storedCalendar(ledger);
    if (usable && !isStale(usable, today))
      return set({ on: true, note: `on: calendar of ${usable.fetchedOn} (today's refresh failed: ${why})` });
    return set({ on: false, note: `unavailable (${why}): ideas are not checked for earnings` });
  }
}

function storedCalendar(ledger: Ledger): StoredCalendar | null {
  const raw = ledger.getState(CALENDAR);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as StoredCalendar;
  } catch {
    return null;
  }
}

const isStale = (c: StoredCalendar, today: string) => c.fetchedOn < addDays(today, -STALE_DAYS);

/** The last recorded status, for the dashboard. */
export function earningsStatus(ledger: Ledger, _now = new Date()): EarningsStatus {
  const raw = ledger.getState(STATUS);
  if (!raw) return { on: false, note: "not checked yet" };
  try {
    return JSON.parse(raw) as EarningsStatus;
  } catch {
    return { on: false, note: "not checked yet" };
  }
}

/** Every stock blacked out for the session after `basedOn`, with why. Empty without a fresh calendar. */
export function earningsBlackout(ledger: Ledger, basedOn: string, now = new Date()): Map<string, string> {
  const out = new Map<string, string>();
  const c = storedCalendar(ledger);
  if (!basedOn || !c || isStale(c, newYorkNow(now).date)) return out;
  const tradeDay = nextTradingDay(basedOn);
  const bySymbol = new Map<string, Report[]>();
  for (const [symbol, date, time] of c.reports) {
    const list = bySymbol.get(symbol) ?? [];
    list.push({ date, time });
    bySymbol.set(symbol, list);
  }
  for (const [symbol, list] of bySymbol) {
    const why = blackout(list, basedOn, tradeDay);
    if (why) out.set(symbol, why);
  }
  return out;
}

/**
 * Stocks reporting earnings anywhere inside a multi-session hold: after the close of `basedOn` (the plan
 * is drawn then), or before or during any of `sessions`. A report after the close of the last session is
 * fine: the trade is out by then. Empty without a fresh calendar, as for the one-day blackout.
 */
export function holdBlackout(
  ledger: Ledger,
  basedOn: string,
  sessions: readonly string[],
  now = new Date(),
): Map<string, string> {
  const out = new Map<string, string>();
  const c = storedCalendar(ledger);
  if (!basedOn || sessions.length === 0 || !c || isStale(c, newYorkNow(now).date)) return out;
  const last = sessions[sessions.length - 1];
  for (const [symbol, date, time] of c.reports) {
    if (out.has(symbol)) continue;
    if (date === basedOn && time !== "pre-market")
      out.set(symbol, `reports earnings ${time === "post-market" ? "after the close " : ""}on ${basedOn}`);
    else if (sessions.includes(date) && !(date === last && time === "post-market"))
      out.set(symbol, `reports earnings on ${date}, inside the hold`);
  }
  return out;
}

/** Stocks in `symbols` that report on `date`, each with when, from the stored calendar. */
export function reportsOn(
  ledger: Ledger,
  date: string,
  symbols: ReadonlySet<string>,
  now = new Date(),
): { symbol: string; time: ReportTime }[] {
  const c = storedCalendar(ledger);
  if (!c || isStale(c, newYorkNow(now).date)) return [];
  return c.reports
    .filter(([symbol, d]) => d === date && symbols.has(symbol))
    .map(([symbol, , time]) => ({ symbol, time }))
    .sort((a, b) => a.symbol.localeCompare(b.symbol));
}

/** Calendar days from `today` to the stock's next report in the stored calendar, or null if none is known. */
export function daysToReport(ledger: Ledger, symbol: string, today: string, now = new Date()): number | null {
  const c = storedCalendar(ledger);
  if (!c || isStale(c, newYorkNow(now).date)) return null;
  const next = c.reports
    .filter(([s, d]) => s === symbol && d >= today)
    .map(([, d]) => d)
    .sort()[0];
  if (!next) return null;
  return Math.round((Date.parse(`${next}T12:00:00Z`) - Date.parse(`${today}T12:00:00Z`)) / 86_400_000);
}
