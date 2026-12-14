import { isTradingDay, wallClock, zonedInstant } from "../core/calendar.ts";
import { clockLabel, newYorkNow } from "../core/clock.ts";
import type { Ledger } from "../core/db.ts";
import type { Alert, DeskConfig } from "../core/types.ts";

/** What to do with a run's new alerts: hold them for the morning list, or send them (after the list, once). */
export interface Delivery {
  /** Before the morning list's time: nothing goes to the phone yet. */
  hold: boolean;
  /** The morning list itself, sent once a day ahead of the alerts it lists. */
  header: string | null;
  /** State key that records the morning list went out today. */
  key: string | null;
  /** Alerts to send now, in order: the held ones first, then this run's. */
  alerts: Alert[];
}

/**
 * Overnight and pre-market ideas are logged quietly and sent together at the morning list's time
 * (`intraday.digestAt`), with the morning scan's own ideas: one morning batch, no pings in the night.
 * The list takes every alert of the day not yet on the phone, so one that a failed send left behind
 * still goes out with it. After that, new ideas go out as they come.
 */
export function morningDelivery(
  ledger: Ledger,
  config: DeskConfig,
  fresh: readonly Alert[],
  now: Date,
): Delivery {
  const digestAt = config.intraday?.digestAt;
  const today = newYorkNow(now).date;
  if (!digestAt || !isTradingDay(today)) return { hold: false, header: null, key: null, alerts: [...fresh] };
  const tz = config.timezone;
  const due = zonedInstant(today, digestAt, tz);
  if (now < due) return { hold: true, header: null, key: null, alerts: [] };
  const key = `digest:${today}`;
  if (ledger.getState(key)) return { hold: false, header: null, key: null, alerts: [...fresh] };
  const freshIds = new Set(fresh.map((a) => a.id));
  const held = ledger
    .unsentAlerts(zonedInstant(today, "00:00", tz).toISOString(), now.toISOString())
    .filter((a) => !freshIds.has(a.id));
  const alerts = [...held, ...fresh];
  return { hold: false, header: digestText(ledger, config, alerts, now), key, alerts };
}

/** The morning list: one line per idea that passed every check, each followed by its own alert. */
export function digestText(ledger: Ledger, config: DeskConfig, alerts: readonly Alert[], now: Date): string {
  const tz = config.timezoneLabel;
  const head = `MORNING LIST (paper), ${clockLabel(wallClock(now, config.timezone))} ${tz}`;
  if (alerts.length === 0)
    return [
      head,
      "Nothing passed every check overnight or this morning. New ideas will come as they show up.",
    ].join("\n");
  const lines = alerts.map((a, i) => {
    const p = ledger.proposal(a.proposalId);
    const kind = (a.text.split("\n")[0] ?? "").replace(/ \(paper\).*$/, "").toLowerCase();
    if (!p) return `${i + 1}. ${kind}`;
    const verb = p.side === "long" ? "BUY" : "SELL SHORT";
    return `${i + 1}. ${verb} ${p.symbol} $${p.entryLow.toFixed(2)} to $${p.entryHigh.toFixed(2)} (${kind})`;
  });
  return [
    head,
    `${alerts.length} idea${alerts.length === 1 ? "" : "s"} passed every check overnight and this morning:`,
    ...lines,
    "Each follows below with its order ticket and buttons. Paper only: nothing is ordered.",
  ].join("\n");
}
