import type { Bar } from "./types.ts";

/** The date and minutes past midnight in New York, where US stocks trade. */
export function newYorkNow(now = new Date()): { date: string; minutes: number } {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-CA", {
      timeZone: "America/New_York",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    })
      .formatToParts(now)
      .map((p) => [p.type, p.value]),
  );
  return {
    date: `${parts.year}-${parts.month}-${parts.day}`,
    minutes: Number(parts.hour) * 60 + Number(parts.minute),
  };
}

/** 4:15 pm New York: by then the day's bar is final enough to grade or plan from. */
const SETTLED_MINUTES = 16 * 60 + 15;

/** Drops today's bar while the session may still be trading, so plans and grades use finished sessions. */
export function completedBars(bars: readonly Bar[], now = new Date()): Bar[] {
  const ny = newYorkNow(now);
  const last = bars[bars.length - 1];
  if (last && last.date >= ny.date && ny.minutes < SETTLED_MINUTES) return bars.slice(0, -1);
  return [...bars];
}

/** "2026-11-27" as "Fri Nov 27". */
export function dayLabel(date: string): string {
  return new Date(`${date}T12:00:00Z`).toLocaleDateString("en-US", {
    timeZone: "UTC",
    weekday: "short",
    month: "short",
    day: "numeric",
  });
}

/** "13:45" as "1:45 PM". */
export function clockLabel(hhmm: string): string {
  const [h = 0, m = 0] = hhmm.split(":").map(Number);
  return `${h % 12 || 12}:${String(m).padStart(2, "0")} ${h < 12 ? "AM" : "PM"}`;
}

/** The Monday of the week holding `date`, as YYYY-MM-DD: the weekly stop's window. */
export function weekStart(date: string): string {
  const d = new Date(`${date}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
  return d.toISOString().slice(0, 10);
}
