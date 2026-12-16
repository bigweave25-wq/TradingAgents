// The US stock market's calendar (NYSE rules), computed rather than listed so it never runs out:
// weekends, the ten full-day holidays, and the 1 PM early closes. Rules as NYSE applies them today:
// - a holiday on a Saturday is observed on the Friday before, on a Sunday the Monday after, except
//   New Year's Day on a Saturday, which is not observed (the year-end close stays open);
// - early closes at 1:00 PM ET: the day before Independence Day (when it is a weekday and not itself
//   a holiday), the day after Thanksgiving, and Christmas Eve (when it is a weekday).
// One-off closures (a national day of mourning, a storm) can't be computed; add them to EXTRA_CLOSED.

/** Unscheduled closures announced by NYSE. */
export const EXTRA_CLOSED: ReadonlySet<string> = new Set<string>([
  "2025-01-09", // National Day of Mourning for President Carter
]);

const iso = (y: number, m: number, d: number) =>
  `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
const weekday = (date: string) => new Date(`${date}T12:00:00Z`).getUTCDay();

export function addDays(date: string, days: number): string {
  const d = new Date(`${date}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** The nth (1-based) given weekday of a month; n = -1 for the last. */
function nthWeekday(y: number, m: number, dow: number, n: number): string {
  if (n > 0) {
    const first = weekday(iso(y, m, 1));
    return iso(y, m, 1 + ((dow - first + 7) % 7) + (n - 1) * 7);
  }
  const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const last = weekday(iso(y, m, lastDay));
  return iso(y, m, lastDay - ((last - dow + 7) % 7));
}

/** Easter Sunday (Gregorian), by the anonymous Gregorian algorithm. */
function easter(y: number): string {
  const a = y % 19;
  const b = Math.floor(y / 100);
  const c = y % 100;
  const d = Math.floor(b / 4);
  const e = b % 4;
  const f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4);
  const k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31);
  const day = ((h + l - 7 * m + 114) % 31) + 1;
  return iso(y, month, day);
}

/** A fixed-date holiday moved to its observed weekday. */
function observed(date: string): string {
  const dow = weekday(date);
  if (dow === 6) return addDays(date, -1);
  if (dow === 0) return addDays(date, 1);
  return date;
}

const cache = new Map<number, Map<string, string>>();

/** The full-day market holidays of a year, date to name. */
export function marketHolidays(y: number): ReadonlyMap<string, string> {
  const hit = cache.get(y);
  if (hit) return hit;
  const out = new Map<string, string>();
  const newYear = iso(y, 1, 1);
  if (weekday(newYear) !== 6) out.set(observed(newYear), "New Year's Day");
  out.set(nthWeekday(y, 1, 1, 3), "Martin Luther King Jr. Day");
  out.set(nthWeekday(y, 2, 1, 3), "Presidents' Day");
  out.set(addDays(easter(y), -2), "Good Friday");
  out.set(nthWeekday(y, 5, 1, -1), "Memorial Day");
  if (y >= 2022) out.set(observed(iso(y, 6, 19)), "Juneteenth");
  out.set(observed(iso(y, 7, 4)), "Independence Day");
  out.set(nthWeekday(y, 9, 1, 1), "Labor Day");
  out.set(nthWeekday(y, 11, 4, 4), "Thanksgiving");
  out.set(observed(iso(y, 12, 25)), "Christmas");
  cache.set(y, out);
  return out;
}

/** The holiday's name if the market is closed all day on `date` for a holiday, else null. */
export function holidayName(date: string): string | null {
  if (EXTRA_CLOSED.has(date)) return "unscheduled closure";
  return marketHolidays(Number(date.slice(0, 4))).get(date) ?? null;
}

export function isTradingDay(date: string): boolean {
  const dow = weekday(date);
  return dow !== 0 && dow !== 6 && holidayName(date) === null;
}

/** The first trading day after `date`. */
export function nextTradingDay(date: string): string {
  let d = addDays(date, 1);
  while (!isTradingDay(d)) d = addDays(d, 1);
  return d;
}

/** The last trading day before `date`. */
export function previousTradingDay(date: string): string {
  let d = addDays(date, -1);
  while (!isTradingDay(d)) d = addDays(d, -1);
  return d;
}

/**
 * The finished session whose plans trade on `today` (New York date): the trading day before it. On a
 * weekend or holiday, the plans for the next trading day. Alerts are filed under this session.
 */
export function sessionTradedOn(today: string): string {
  return previousTradingDay(isTradingDay(today) ? today : nextTradingDay(today));
}

/** "13:00" (New York time) on a 1 PM early-close day, else null. */
export function earlyClose(date: string): string | null {
  if (!isTradingDay(date)) return null;
  const y = Number(date.slice(0, 4));
  const july3 = iso(y, 7, 3);
  if (date === july3 && observed(iso(y, 7, 4)) !== july3) return "13:00";
  if (date === addDays(nthWeekday(y, 11, 4, 4), 1)) return "13:00";
  if (date === iso(y, 12, 24)) return "13:00";
  return null;
}

/** Minutes east of UTC that `timeZone` is at `instant`. */
export function zoneOffsetMinutes(instant: Date, timeZone: string): number {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    })
      .formatToParts(instant)
      .map((p) => [p.type, p.value]),
  );
  const asUtc = Date.UTC(
    Number(parts.year),
    Number(parts.month) - 1,
    Number(parts.day),
    Number(parts.hour),
    Number(parts.minute),
  );
  return Math.round((asUtc - Math.floor(instant.getTime() / 60_000) * 60_000) / 60_000);
}

/** The instant a wall-clock time `hhmm` on `date` happens in `timeZone`. */
export function zonedInstant(date: string, hhmm: string, timeZone: string): Date {
  const [h = 0, m = 0] = hhmm.split(":").map(Number);
  const guess = Date.UTC(
    Number(date.slice(0, 4)),
    Number(date.slice(5, 7)) - 1,
    Number(date.slice(8, 10)),
    h,
    m,
  );
  let instant = new Date(guess - zoneOffsetMinutes(new Date(guess), timeZone) * 60_000);
  // Once more, in case the guess landed across a daylight-saving change.
  instant = new Date(guess - zoneOffsetMinutes(instant, timeZone) * 60_000);
  return instant;
}

/** `instant` as "HH:MM" in `timeZone`. */
export function wallClock(instant: Date, timeZone: string): string {
  return new Intl.DateTimeFormat("en-GB", {
    timeZone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(instant);
}

/**
 * The out-by time for a session, in the desk's time zone: the configured time, or 15 minutes before
 * an early close if that comes first.
 */
export function outByFor(session: string, outBy: string, timeZone: string): string {
  const close = earlyClose(session);
  if (!close) return outBy;
  const early = new Date(zonedInstant(session, close, "America/New_York").getTime() - 15 * 60_000);
  const configured = zonedInstant(session, outBy, timeZone);
  return early < configured ? wallClock(early, timeZone) : outBy;
}
