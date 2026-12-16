import { newYorkNow } from "../core/clock.ts";
import type { Ledger } from "../core/db.ts";

/**
 * Alpha Vantage's free key allows 25 calls a day. The desk spends them in this order: the earnings
 * calendar first (one call a day, cached), then company overviews for the top pick's float and sector
 * (cached 30 days), which stop while a reserve is left for the calendar's retries. When the day's calls
 * are used up, the call isn't made: the earnings blackout keeps the last calendar it read (and the SEC
 * estimated dates), and the top pick goes without its float and sector edges.
 */
export const AV_BUDGET = {
  perDay: 25,
  /** Calls kept back for the earnings calendar: overviews stop once only this many are left. */
  reserve: 5,
} as const;

export type AvUse = "earnings" | "overview";

const key = (date: string) => `av:calls:${date}`;

export function avCallsToday(ledger: Ledger, now = new Date()): number {
  const n = Number(ledger.getState(key(newYorkNow(now).date)) ?? 0);
  return Number.isFinite(n) ? n : 0;
}

/** True when a call for this use fits today's budget. */
export function avAllowed(ledger: Ledger, use: AvUse, now = new Date()): boolean {
  const left = AV_BUDGET.perDay - avCallsToday(ledger, now);
  return use === "earnings" ? left > 0 : left > AV_BUDGET.reserve;
}

/**
 * Wraps a fetch so each Alpha Vantage call is counted, and a call over the budget isn't made: it answers
 * 429, which the callers already treat as "no data this time".
 */
export function budgeted(
  ledger: Ledger,
  use: AvUse,
  get: (url: string) => Promise<Response>,
  now: () => Date = () => new Date(),
): (url: string) => Promise<Response> {
  return async (url) => {
    const at = now();
    if (!avAllowed(ledger, use, at)) return new Response(null, { status: 429 });
    ledger.setState(key(newYorkNow(at).date), String(avCallsToday(ledger, at) + 1));
    return get(url);
  };
}

export function avBudgetNote(ledger: Ledger, now = new Date()): string | null {
  const used = avCallsToday(ledger, now);
  if (used < AV_BUDGET.perDay - AV_BUDGET.reserve) return null;
  return `Alpha Vantage: ${used} of ${AV_BUDGET.perDay} calls used today. Company overviews wait for tomorrow; the earnings blackout keeps its last calendar.`;
}
