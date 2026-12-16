import { isTradingDay, wallClock, zonedInstant } from "../core/calendar.ts";
import { clockLabel, newYorkNow } from "../core/clock.ts";
import type { Ledger } from "../core/db.ts";
import type { Alert, DeskConfig } from "../core/types.ts";
import type { ReportTime } from "../data/earnings.ts";
import { PartialSendError } from "../notify/telegram.ts";
import { moodToday, moodWords } from "../risk/mood.ts";
import { type Regime, regimeLine } from "../risk/regime.ts";
import { phoneStop } from "./state.ts";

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
  /** Why nothing goes to the phone (the kill switch or the drawdown halt), or null. */
  stopped: string | null;
  /** Alerts kept off the phone for good by the stop, this time. */
  suppressed: number;
  /** Held or unsent alerts dropped because their last entry time has passed, this run. */
  stale: number;
  /**
   * The same, counted for today's morning list until it goes: this run's and any dropped by an earlier
   * run whose list failed to send.
   */
  staleForList: number;
}

/**
 * The last time an alert may still be entered today: its out-by time, less the gap the scans keep
 * before it (`intraday.stopBeforeOutByMinutes`, 30 minutes by default). After it, its prices are stale.
 */
export function entryClosesAt(alert: Pick<Alert, "outBy">, config: DeskConfig, today: string): Date {
  const outBy = zonedInstant(today, alert.outBy, config.timezone);
  return new Date(outBy.getTime() - (config.intraday?.stopBeforeOutByMinutes ?? 30) * 60_000);
}

/**
 * Overnight and pre-market ideas are logged quietly and sent together at the morning list's time
 * (`intraday.digestAt`), with the morning scan's own ideas: one morning batch, no pings in the night.
 * The list takes every alert of the day not yet on the phone, so one that a failed send left behind
 * still goes out with it. After that, new ideas go out as they come, with any that failed to send.
 * A held or left-behind alert whose last entry time has passed is dropped for good, and the list says
 * how many. While the kill switch or the drawdown halt is on, nothing goes: every alert waiting is
 * marked suppressed in the ledger, so none goes out after "resume" either.
 */
export function morningDelivery(
  ledger: Ledger,
  config: DeskConfig,
  fresh: readonly Alert[],
  now: Date,
): Delivery {
  const today = newYorkNow(now).date;
  const tz = config.timezone;
  const freshIds = new Set(fresh.map((a) => a.id));
  const waiting = () =>
    ledger
      .unsentAlerts(zonedInstant(today, "00:00", tz).toISOString(), now.toISOString())
      .filter((a) => !freshIds.has(a.id));
  const stopped = phoneStop(ledger);
  if (stopped) {
    const ids = [...waiting(), ...fresh].map((a) => a.id);
    ledger.suppressAlerts(ids, stopped);
    return {
      hold: false,
      header: null,
      key: null,
      alerts: [],
      stopped,
      suppressed: ids.length,
      stale: 0,
      staleForList: 0,
    };
  }
  const none = { stopped: null, suppressed: 0, stale: 0, staleForList: 0 };
  const digestAt = config.intraday?.digestAt;
  if (!digestAt || !isTradingDay(today))
    return { hold: false, header: null, key: null, alerts: [...fresh], ...none };
  const due = zonedInstant(today, digestAt, tz);
  if (now < due) return { hold: true, header: null, key: null, alerts: [], ...none };
  // Held or left behind by a failed send: only while it can still be entered.
  const all = waiting();
  const stale = all.filter((a) => now >= entryClosesAt(a, config, today));
  ledger.suppressAlerts(
    stale.map((a) => a.id),
    "too late to enter",
  );
  const alerts = [...all.filter((a) => !stale.includes(a)), ...fresh];
  const key = `digest:${today}`;
  // After the list: what a failed send left behind goes out again with this run's own.
  if (ledger.getState(key))
    return { hold: false, header: null, key: null, alerts, ...none, stale: stale.length };
  // Before it: the list says how many were dropped today, also by a run whose list failed to go.
  const staleKey = `${key}:stale`;
  const staleForList = (Number(ledger.getState(staleKey)) || 0) + stale.length;
  if (stale.length) ledger.setState(staleKey, String(staleForList));
  return {
    hold: false,
    header: digestText(ledger, config, alerts, now, null, staleForList),
    key,
    alerts,
    ...none,
    stale: stale.length,
    staleForList,
  };
}

/**
 * Sends the morning list and marks it done for the day, but only once it went: if it fails, the next
 * run sends it again, with the alerts it lists. A long list whose first part went but a later part
 * failed counts as sent: sending it again would put the first part on the phone twice, and each idea
 * follows in its own alert anyway. Returns whether it went.
 */
export async function sendMorningList(
  ledger: Ledger,
  key: string,
  now: Date,
  send: () => Promise<unknown>,
): Promise<boolean> {
  try {
    await send();
  } catch (error) {
    if (!(error instanceof PartialSendError && error.sent > 0)) return false;
  }
  ledger.setState(key, now.toISOString());
  return true;
}

/**
 * The morning list: one line per idea that passed every check, each followed by its own alert. With a
 * top pick, its lines lead the list and its row is starred. `stale` counts held ideas dropped because
 * it is too late to enter them.
 */
export function digestText(
  ledger: Ledger,
  config: DeskConfig,
  alerts: readonly Alert[],
  now: Date,
  top: { alertId: string; lines: readonly string[] } | null = null,
  stale = 0,
): string {
  const tz = config.timezoneLabel;
  // One short line under the title: the market mood the scan read (risk/mood.ts), when it is recent.
  const mood = moodToday(ledger);
  const fresh =
    mood &&
    Date.parse(`${newYorkNow(now).date}T00:00:00Z`) - Date.parse(`${mood.date}T00:00:00Z`) <= 6 * 86_400_000;
  const head = [
    `MORNING LIST (paper), ${clockLabel(wallClock(now, config.timezone))} ${tz}`,
    ...(mood && fresh ? [`Market mood: ${moodWords(mood.label)}`] : []),
  ].join("\n");
  const dropped = stale
    ? [
        `${stale} held idea${stale === 1 ? "" : "s"} dropped: too late to enter today, so the prices were stale.`,
      ]
    : [];
  if (alerts.length === 0)
    return [
      head,
      "Nothing passed every check overnight or this morning. New ideas will come as they show up.",
      ...dropped,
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
    ...dropped,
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

/**
 * Whether the morning list for the day this scan stands for already went to the phone (a run by hand
 * counts: it is not one of the two scan slots). The list is marked in the ledger as `digest:<New York
 * date>` when it is sent. A scan whose slot is from an earlier day does not match today's list.
 */
export function morningListSent(ledger: Ledger, t: { slot: Date | null }, now: Date = new Date()): boolean {
  const today = newYorkNow(now).date;
  const scanDay = t.slot ? newYorkNow(t.slot).date : today;
  return scanDay === today && Boolean(ledger.getState(`digest:${today}`));
}
