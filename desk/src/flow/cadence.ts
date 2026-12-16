import type { Ledger } from "../core/db.ts";

/**
 * Weekly review, monthly upgrades. The weekly job works out and reports every comparison each week, but
 * anything that changes how the desk behaves from its results (a challenger taking over a strategy
 * family, the trade score's weights, the vote weights, the mood gate) takes effect at most once per
 * UPGRADE_DAYS for each thing that changes. A month of results moves a rule; a lucky week can't.
 *
 * Safety calls are not upgrades and keep their own timing: the kill switch, a bench, probation.
 */
export const UPGRADE_DAYS = 28;

const key = (what: string) => `upgrade:${what}`;

function addDays(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** The first day something last changed on `last` (or never: null) may change again. */
export function nextAfter(last: string | null, today: string): string {
  if (!last) return today;
  const next = addDays(last, UPGRADE_DAYS);
  return next > today ? next : today;
}

/** When `what` last changed (YYYY-MM-DD), or null if never. */
export function lastUpgrade(ledger: Ledger, what: string): string | null {
  return ledger.getState(key(what));
}

/** The first day `what` may change again. */
export function nextUpgrade(ledger: Ledger, what: string, today: string): string {
  return nextAfter(lastUpgrade(ledger, what), today);
}

/** May `what` change today? */
export function upgradeDue(ledger: Ledger, what: string, today: string): boolean {
  return nextUpgrade(ledger, what, today) <= today;
}

/** Records that `what` changed today, starting its next wait. */
export function markUpgrade(ledger: Ledger, what: string, today: string): void {
  ledger.setState(key(what), today);
}
