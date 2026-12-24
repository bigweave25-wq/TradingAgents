import { zonedInstant } from "../core/calendar.ts";
import type { Ledger } from "../core/db.ts";
import type { Costs, GradePlan } from "../engine/grade.ts";
import { gradeMinutes, type MinuteBar } from "../engine/gradeMinutes.ts";
import { stopTooTight } from "../risk/riskDesk.ts";

/**
 * The wait-for-the-open test: each graded day trade is graded again as if no entry were allowed
 * before 8:05 AM MT (10:05 New York), beside the current start graded on the same minutes (entries from
 * the alert for an intraday idea, or from the open for the morning list). Shadow only: it changes nothing until the record says waiting is better.
 */
export const WAIT_FROM_NY = "10:05";
const KEY = "waitopen:record";

export interface WaitRecord {
  /** proposal id to [desk R, wait R]; a skipped wait (no entry after 10:05) counts 0R. */
  trades: Record<string, [number, number]>;
}

export function waitRecord(ledger: Ledger): WaitRecord {
  try {
    const raw = ledger.getState(KEY);
    const r = raw ? (JSON.parse(raw) as WaitRecord) : null;
    return r && typeof r.trades === "object" ? r : { trades: {} };
  } catch {
    return { trades: {} };
  }
}

/** The wait copy's R for one day trade, from the day's minutes at or after 10:05 New York. */
export function waitR(
  id: string,
  plan: GradePlan,
  minutes: readonly MinuteBar[],
  session: string,
  outBy: Date,
  costs: Costs,
): number {
  const from = zonedInstant(session, WAIT_FROM_NY, "America/New_York").getTime();
  const later = minutes.filter((m) => new Date(m.t).getTime() >= from);
  const o = gradeMinutes(id, plan, later, outBy, costs);
  return o ? o.r : 0;
}

/**
 * The current start's R for a morning plan on the same minutes as the wait copy, from the 9:30 New York
 * open. The desk's own grade of a morning plan is worst case on the daily bar, which is harsher than a
 * minute grade; grading both copies on minutes keeps the test fair. No minutes from the open: 0R.
 */
export function openR(
  id: string,
  plan: GradePlan,
  minutes: readonly MinuteBar[],
  session: string,
  outBy: Date,
  costs: Costs,
): number {
  const from = zonedInstant(session, "09:30", "America/New_York").getTime();
  const fromOpen = minutes.filter((m) => new Date(m.t).getTime() >= from);
  const o = gradeMinutes(id, plan, fromOpen, outBy, costs);
  return o ? o.r : 0;
}

const PRUNED_KEY = "waitopen:tight-pruned";

/**
 * Once: drops the trades whose stop was only cents from the entry (cash-like funds such as SHV, whose
 * cost alone was several R) from the record, so they stop skewing the comparison. A trade whose idea is
 * no longer in the ledger is kept. Returns how many were dropped; later calls do nothing.
 */
export function dropTightStops(ledger: Ledger, minStopPct?: number): number {
  if (ledger.getState(PRUNED_KEY)) return 0;
  const rec = waitRecord(ledger);
  let dropped = 0;
  for (const id of Object.keys(rec.trades)) {
    const p = ledger.proposal(id);
    if (!p) continue;
    if (stopTooTight(p.side === "long" ? p.entryHigh : p.entryLow, p.stop, minStopPct)) {
      delete rec.trades[id];
      dropped++;
    }
  }
  if (dropped) ledger.setState(KEY, JSON.stringify(rec));
  ledger.setState(PRUNED_KEY, new Date().toISOString());
  return dropped;
}

export function saveWait(ledger: Ledger, id: string, deskR: number, wait: number): void {
  const rec = waitRecord(ledger);
  rec.trades[id] = [Math.round(deskR * 100) / 100, Math.round(wait * 100) / 100];
  // The latest 500 trades are plenty.
  const kept = Object.entries(rec.trades).slice(-500);
  ledger.setState(KEY, JSON.stringify({ trades: Object.fromEntries(kept) }));
}

const MISSED_KEY = "waitopen:missed";
/** How many days a trade without prices is tried again before the test goes on without it. */
const MISSED_DAYS = 7;

/** Trades still owed to the test because their minute prices couldn't be read: id to session. */
export function missedWaits(ledger: Ledger): Record<string, string> {
  try {
    const raw: unknown = JSON.parse(ledger.getState(MISSED_KEY) ?? "{}");
    return raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, string>) : {};
  } catch {
    return {};
  }
}

/** Keeps the trades to try again next evening, dropping those whose session is over a week back. */
export function saveMissedWaits(ledger: Ledger, missed: Record<string, string>, now = new Date()): void {
  const oldest = new Date(now.getTime() - MISSED_DAYS * 86_400_000).toISOString().slice(0, 10);
  const kept = Object.entries(missed).filter(([, session]) => session >= oldest);
  ledger.setState(MISSED_KEY, JSON.stringify(Object.fromEntries(kept)));
}

const r2 = (r: number) => `${r >= 0 ? "+" : ""}${r.toFixed(2)}R`;

/** One line comparing the two, or null before there are 5 trades. */
export function waitLine(rec: WaitRecord): string | null {
  const pairs = Object.values(rec.trades);
  if (pairs.length < 5) return null;
  const desk = pairs.reduce((s, [d]) => s + d, 0);
  const wait = pairs.reduce((s, [, w]) => s + w, 0);
  const verdict =
    pairs.length < 30 ? "too early to call" : wait > desk ? "waiting is ahead" : "the current start is ahead";
  return `⏳ Wait-for-8:05 test, ${pairs.length} day trades: current start ${r2(desk)}, waiting ${r2(wait)} (${verdict}).`;
}
