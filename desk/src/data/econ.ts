// The big scheduled economic releases: Fed rate decisions (2:00 PM ET), CPI and the jobs report (both
// 8:30 AM ET). Markets swing hard around them, so on those sessions the Risk Desk halves new paper sizes
// (or skips new day trades, by config). Dates are copied from the official schedules, not fetched:
//   FOMC: https://www.federalreserve.gov/monetarypolicy/fomccalendars.htm (as of 2026-12-09)
//   CPI and Employment Situation: https://www.bls.gov/schedule/2027/home.htm
// Add the next year's dates when the agencies publish them; the morning log warns 45 days before the end.

import type { DeskConfig } from "../core/types.ts";

export type EconEvent = "fomc" | "cpi" | "jobs";
export type EconAction = "halve" | "skip" | "off";

export const ECON_NAMES: Record<EconEvent, string> = {
  fomc: "Fed rate decision (2:00 PM ET)",
  cpi: "CPI inflation report (8:30 AM ET)",
  jobs: "jobs report (8:30 AM ET)",
};

/** Second day of each FOMC meeting, when the decision comes out. */
const FOMC = [
  "2027-01-27",
  "2027-03-17",
  "2027-04-28",
  "2027-06-09",
  "2027-07-28",
  "2027-09-15",
  "2027-10-27",
  "2027-11-17",
];

const CPI = [
  "2027-01-13",
  "2027-02-11",
  "2027-03-10",
  "2027-04-13",
  "2027-05-12",
  "2027-06-10",
  "2027-07-14",
  "2027-08-11",
  "2027-09-14",
  "2027-10-14",
  "2027-11-10",
  "2027-12-10",
];

const JOBS = [
  "2027-01-08",
  "2027-02-05",
  "2027-03-05",
  "2027-04-02",
  "2027-05-07",
  "2027-06-04",
  "2027-07-02",
  "2027-08-06",
  "2027-09-03",
  "2027-10-08",
  "2027-11-05",
  "2027-12-03",
];

export const ECON_CALENDAR: Readonly<Record<EconEvent, readonly string[]>> = {
  fomc: FOMC,
  cpi: CPI,
  jobs: JOBS,
};

/** The last date the calendar covers. */
export const ECON_CALENDAR_ENDS = [...FOMC, ...CPI, ...JOBS].sort().at(-1) as string;

/** What each event does to new paper trades: halve their size by default. */
export const ECON_DEFAULTS: Record<EconEvent, EconAction> = { fomc: "halve", cpi: "halve", jobs: "halve" };

export interface EconDay {
  events: EconEvent[];
  /** The strictest action of the day's events. */
  action: "halve" | "skip";
  /** e.g. "CPI inflation report (8:30 AM ET)". */
  label: string;
}

/** The session's scheduled releases and what the desk does about them, or null on a quiet day. */
export function econDay(
  session: string,
  config: Pick<DeskConfig, "econGuard">,
  calendar: Readonly<Record<EconEvent, readonly string[]>> = ECON_CALENDAR,
): EconDay | null {
  const actions = { ...ECON_DEFAULTS, ...config.econGuard };
  const events = (Object.keys(calendar) as EconEvent[]).filter(
    (e) => actions[e] !== "off" && calendar[e].includes(session),
  );
  if (events.length === 0) return null;
  return {
    events,
    action: events.some((e) => actions[e] === "skip") ? "skip" : "halve",
    label: events.map((e) => ECON_NAMES[e]).join(" and "),
  };
}

/** A line for the morning list on an event day. */
export function econLine(day: EconDay): string {
  return day.action === "skip"
    ? `📅 ${day.label} today: no new day trades, as the guard is set.`
    : `📅 ${day.label} today: new paper trades are sized at half.`;
}

/** A reminder once the calendar is within 45 days of its end, or null. */
export function econCoverageNote(today: string): string | null {
  const end = new Date(`${ECON_CALENDAR_ENDS}T12:00:00Z`);
  const left = Math.round((end.getTime() - new Date(`${today}T12:00:00Z`).getTime()) / 86_400_000);
  if (left > 45) return null;
  return left < 0
    ? `The economic calendar ended on ${ECON_CALENDAR_ENDS}: add next year's Fed, CPI and jobs dates to data/econ.ts.`
    : `The economic calendar ends on ${ECON_CALENDAR_ENDS}: add next year's Fed, CPI and jobs dates to data/econ.ts.`;
}
