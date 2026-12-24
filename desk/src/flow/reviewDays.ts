/**
 * The desk judges a recipe by days, not by single ideas. One recipe can log dozens of ideas on a busy
 * day and they rise and fall together with that day's market, so twenty ideas from one afternoon say
 * little more than one idea does. Two rules follow, used wherever the desk reads "the last N ideas":
 *
 * - a day is taken whole or not at all. Cutting one in half keeps whichever symbols sort last, which is
 *   the alphabet's choice, not the record's;
 * - every day counts once in the average, however many ideas it held.
 */

/** The fewest trading days any bench, reinstatement, probation or forward retirement is decided on. */
export const REVIEW_DAYS = 5;

export interface DayResults {
  date: string;
  rs: number[];
}

export interface DatedR {
  date: string;
  r: number;
}

const mean = (xs: readonly number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;

/** Results grouped into whole days, oldest first. */
export function byDay(results: readonly DatedR[]): DayResults[] {
  const days = new Map<string, number[]>();
  for (const { date, r } of results) days.set(date, [...(days.get(date) ?? []), r]);
  return [...days].map(([date, rs]) => ({ date, rs })).sort((a, b) => a.date.localeCompare(b.date));
}

/** How many ideas those days hold. */
export const ideasIn = (days: readonly DayResults[]): number => days.reduce((n, d) => n + d.rs.length, 0);

/** The average R a trade with every day counted once, or null without any. */
export const dayAverage = (days: readonly DayResults[]): number | null =>
  days.length ? mean(days.map((d) => mean(d.rs))) : null;

/** The first whole days holding at least `ideas` ideas over at least `minDays` days, or null: too few yet. */
export function firstDays(
  days: readonly DayResults[],
  ideas: number,
  minDays: number = REVIEW_DAYS,
): DayResults[] | null {
  for (let n = minDays; n <= days.length; n++) {
    const taken = days.slice(0, n);
    if (ideasIn(taken) >= ideas) return taken;
  }
  return null;
}

/** The newest whole days holding at least `ideas` ideas over at least `minDays` days, oldest first, or null. */
export function lastDays(
  days: readonly DayResults[],
  ideas: number,
  minDays: number = REVIEW_DAYS,
): DayResults[] | null {
  return firstDays([...days].reverse(), ideas, minDays)?.reverse() ?? null;
}
