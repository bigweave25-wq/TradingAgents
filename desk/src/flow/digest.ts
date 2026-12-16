import { isTradingDay, wallClock, zonedInstant } from "../core/calendar.ts";
import { clockLabel, newYorkNow } from "../core/clock.ts";
import type { Ledger } from "../core/db.ts";
import type { Alert, DeskConfig } from "../core/types.ts";
import type { ReportTime } from "../data/earnings.ts";
import { type Regime, regimeLine } from "../risk/regime.ts";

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
 * still goes out with it. After that, new ideas go out as they come, with any that failed to send.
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
  const freshIds = new Set(fresh.map((a) => a.id));
  if (ledger.getState(key)) {
    // After the list: an alert a failed send left behind goes out again with the next run, until its
    // out-by time passes.
    const retry = ledger
      .unsentAlerts(zonedInstant(today, "00:00", tz).toISOString(), now.toISOString())
      .filter((a) => !freshIds.has(a.id) && now < zonedInstant(today, a.outBy, tz));
    return { hold: false, header: null, key: null, alerts: [...retry, ...fresh] };
  }
  const held = ledger
    .unsentAlerts(zonedInstant(today, "00:00", tz).toISOString(), now.toISOString())
    .filter((a) => !freshIds.has(a.id));
  const alerts = [...held, ...fresh];
  return { hold: false, header: digestText(ledger, config, alerts, now), key, alerts };
}

/**
 * The morning list: one line per idea that passed every check, each followed by its own alert. With a
 * top pick, its lines lead the list and its row is starred.
 */
export function digestText(
  ledger: Ledger,
  config: DeskConfig,
  alerts: readonly Alert[],
  now: Date,
  top: { alertId: string; lines: readonly string[] } | null = null,
): string {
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
    return `${i + 1}. ${a.id === top?.alertId ? "⭐ " : ""}${verb} ${p.symbol} $${p.entryLow.toFixed(2)} to $${p.entryHigh.toFixed(2)} (${kind})`;
  });
  return [
    head,
    ...(top ? [...top.lines, ""] : []),
    `${alerts.length} idea${alerts.length === 1 ? "" : "s"} passed every check overnight and this morning:`,
    ...lines,
    "Each follows below with its order ticket and buttons. Paper only: the desk places no order. If the IBKR bridge is running, it places the morning plans on an IBKR paper account.",
  ].join("\n");
}

/** What the morning list says about the market, beside its ideas. Every part is optional. */
export interface MorningContext {
  /** SPY, QQQ and the like: last pre-market price against the prior close. */
  market?: { symbol: string; prevClose: number; last: number }[];
  /** The watch list's biggest pre-market moves. */
  movers?: { symbol: string; prevClose: number; last: number }[];
  regime?: Regime | null;
  earnings?: { symbol: string; time: ReportTime }[];
  swings?: { symbol: string; side: "long" | "short"; lastSession: string; dayLabel: string }[];
}

const pctMove = (x: { prevClose: number; last: number }) => ((x.last - x.prevClose) / x.prevClose) * 100;
const signed = (x: number) => `${x >= 0 ? "+" : ""}${x.toFixed(1)}%`;

/** The market part of the morning list, one line per part that has something to say. */
export function morningContextLines(ctx: MorningContext): string[] {
  const lines: string[] = [];
  const market = (ctx.market ?? []).filter((m) => m.prevClose > 0);
  if (market.length)
    lines.push(
      `MARKET (pre-market, may be delayed): ${market.map((m) => `${m.symbol} ${signed(pctMove(m))} at $${m.last.toFixed(2)}`).join(", ")}.`,
    );
  if (ctx.regime) lines.push(`MOOD: ${regimeLine(ctx.regime)}.`);
  const movers = (ctx.movers ?? []).filter((m) => m.prevClose > 0 && Math.abs(pctMove(m)) >= 1);
  if (movers.length)
    lines.push(
      `MOVERS (watch list, pre-market): ${movers
        .sort((a, b) => Math.abs(pctMove(b)) - Math.abs(pctMove(a)))
        .slice(0, 5)
        .map((m) => `${m.symbol} ${signed(pctMove(m))}`)
        .join(", ")}.`,
    );
  if (ctx.earnings?.length)
    lines.push(
      `EARNINGS TODAY: ${ctx.earnings
        .map(
          (e) =>
            `${e.symbol}${e.time === "pre-market" ? " before the open" : e.time === "post-market" ? " after the close" : ""}`,
        )
        .join(", ")}.`,
    );
  if (ctx.swings?.length)
    lines.push(
      `SWINGS OPEN (paper): ${ctx.swings.map((s) => `${s.symbol} ${s.side}, out by the close of ${s.dayLabel}`).join("; ")}.`,
    );
  return lines;
}
