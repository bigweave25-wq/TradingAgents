import {
  earlyClose,
  isTradingDay,
  nextTradingDay,
  previousTradingDay,
  zonedInstant,
} from "../core/calendar.ts";
import type { Ledger } from "../core/db.ts";
import type { Bar } from "../core/types.ts";
import type { MinuteBar } from "../engine/gradeMinutes.ts";
import { shiftDays } from "./backtest.ts";

/**
 * Two paper-only trackers on QQQ: an opening breakout and a daily dip rule. Both came from posts on X, and
 * neither proved an edge on past prices, so they are followed here on prices nobody had seen when the rules
 * were written down. Each Saturday the finished sessions since the last run are replayed, the results are
 * added to the record, and the weekly report gets one line a rule.
 *
 * Reporting only, always: nothing here alerts, sizes, vetoes, opens a paper ticket or changes a recipe, and
 * nothing in the trade paths imports this file (a test checks). The rules' numbers are fixed: changing one
 * starts a new tracker with a new start day, or the record would be bent to fit its result.
 */
export const TRACKERS = {
  symbol: "QQQ",
  /** The first session that counts. The rules were written down before it. */
  since: "2026-12-28",
  /** Sessions of minute bars one weekly run reads; the rest wait for the next run. */
  maxSessions: 40,
  breakout: {
    /** Entry and stop distance, as a share of the previous session's true range. */
    width: 0.25,
    /** The move, as a share of that range, after which the stop goes to the entry price. */
    toEntry: 0.5,
    maxEntries: 3,
    /** New York minutes of the day: no entry from 13:00, everything closed at 15:55. */
    lastEntry: 13 * 60,
    out: 15 * 60 + 55,
    /** Share of the account risked a trade, with the position capped at the cash in it. */
    risk: 0.01,
    /** Cost a side. */
    cost: 0.0001,
    /** Sessions before the record is worth judging: about a year. */
    enough: 250,
  },
  dip: {
    rsi: 3,
    buyBelow: 22,
    sellAbove: 55,
    trend: 100,
    trendBack: 5,
    average: 10,
    under: 0.99,
    /** Bars the averages need before a signal counts. */
    warmUp: 110,
    cost: 0.001,
    /** Closed trades before the record is worth judging. */
    enough: 20,
  },
} as const;

/** A five-minute bar; `at` is the New York minute of the day it starts. */
export interface FiveMinuteBar {
  at: number;
  open: number;
  high: number;
  low: number;
  close: number;
}

const BELL = 9 * 60 + 30;

/** One session's minute bars as five-minute bars, regular hours only (until 13:00 on an early close). */
export function fiveMinutes(date: string, minutes: readonly MinuteBar[]): FiveMinuteBar[] {
  const bell = zonedInstant(date, "09:30", "America/New_York").getTime();
  const length = earlyClose(date) ? 210 : 390;
  const out = new Map<number, FiveMinuteBar>();
  for (const m of [...minutes].sort((a, b) => Date.parse(a.t) - Date.parse(b.t))) {
    const since = Math.floor((Date.parse(m.t) - bell) / 60_000);
    if (since < 0 || since >= length) continue;
    const at = BELL + since - (since % 5);
    const bar = out.get(at);
    if (!bar) out.set(at, { at, open: m.open, high: m.high, low: m.low, close: m.close });
    else {
      bar.high = Math.max(bar.high, m.high);
      bar.low = Math.min(bar.low, m.low);
      bar.close = m.close;
    }
  }
  return [...out.values()];
}

export interface BreakoutTrade {
  side: 1 | -1;
  entry: number;
  exit: number;
  /** Result on the whole account after costs, as a fraction. */
  account: number;
}

/**
 * One session of the opening breakout. Buy a quarter of yesterday's true range above the open, sell short
 * the same distance below it, stop the same distance from the entry. Once a finished bar has gone half that
 * range in favor, the stop goes to the entry price from the next bar. A level is used again only after the
 * price has come back through it. Inside a bar the order of prices is a guess: an up bar is read low first,
 * a down bar high first.
 */
export function breakoutDay(bars: readonly FiveMinuteBar[], range: number): BreakoutTrade[] {
  const rule = TRACKERS.breakout;
  const first = bars[0];
  if (!first || !(range > 0)) return [];
  const w = rule.width * range;
  const up = first.open + w;
  const down = first.open - w;
  const outAt = bars.findIndex((b) => b.at >= rule.out);
  const last = outAt < 0 ? bars.length - 1 : outAt;
  const trades: BreakoutTrade[] = [];
  let side: 1 | -1 | 0 = 0;
  let entry = 0;
  let stop = 0;
  let entries = 0;
  let moved = false;
  let moveNext = false;
  let longReady = true;
  let shortReady = true;
  const close = (exit: number) => {
    if (side === 0) return;
    const move = side * (exit / entry - 1) - 2 * rule.cost;
    trades.push({ side, entry, exit, account: Math.min((rule.risk * entry) / w, 1) * move });
    side = 0;
  };
  for (const [i, b] of bars.entries()) {
    if (i === last) {
      close(b.at >= rule.out ? b.open : b.close);
      break;
    }
    if (moveNext && side !== 0) {
      stop = entry;
      moveNext = false;
    }
    const path = b.close >= b.open ? [b.open, b.low, b.high, b.close] : [b.open, b.high, b.low, b.close];
    let p = b.open;
    for (const q of path) {
      for (;;) {
        if (side !== 0) {
          const hit = side === 1 ? q <= p && q <= stop : q >= p && q >= stop;
          if (!hit) break;
          const exit = side === 1 ? Math.min(p, stop) : Math.max(p, stop);
          if (side === 1) longReady = exit < up;
          else shortReady = exit > down;
          close(exit);
          p = exit;
          continue;
        }
        if (entries >= rule.maxEntries || b.at >= rule.lastEntry) break;
        const atOpen = p === b.open;
        let next: { side: 1 | -1; price: number } | null = null;
        if (longReady && q >= p && p <= up && up <= q) next = { side: 1, price: up };
        else if (shortReady && q <= p && q <= down && down <= p) next = { side: -1, price: down };
        else if (longReady && atOpen && p > up && q >= p) next = { side: 1, price: p };
        else if (shortReady && atOpen && p < down && q <= p) next = { side: -1, price: p };
        if (!next) break;
        side = next.side;
        entry = next.price;
        stop = entry - side * w;
        entries++;
        moved = false;
        moveNext = false;
        if (side === 1) longReady = false;
        else shortReady = false;
        p = entry;
      }
      if (Math.min(p, q) < up) longReady = true;
      if (Math.max(p, q) > down) shortReady = true;
      p = q;
    }
    if (side !== 0 && !moved) {
      const best = side === 1 ? b.high - entry : entry - b.low;
      if (best >= rule.toEntry * range) {
        moveNext = true;
        moved = true;
      }
    }
  }
  return trades;
}

/** Wilder's RSI for every bar (null until there is a change to read). */
export function rsi(closes: readonly number[], n: number): (number | null)[] {
  let gain = 0;
  let loss = 0;
  return closes.map((c, i) => {
    if (i === 0) return null;
    const change = c - (closes[i - 1] as number);
    const g = Math.max(change, 0);
    const l = Math.max(-change, 0);
    gain = i === 1 ? g : gain + (g - gain) / n;
    loss = i === 1 ? l : loss + (l - loss) / n;
    return loss === 0 ? (gain === 0 ? null : 100) : 100 - 100 / (1 + gain / loss);
  });
}

export interface DipTrade {
  /** Entry and exit days. */
  in: string;
  out: string;
  /** Result after costs, as a fraction of the money in the trade. */
  result: number;
}

/**
 * The daily dip rule over a run of daily bars. Signal at the close: RSI(3) under 22, the 100-day average
 * higher than five sessions ago, and a close at least 1% under the 10-day volume-weighted price. Buy the
 * next open, sell at the first close with RSI(3) over 55. One trade at a time, and no stop.
 */
export function dipTrades(
  bars: readonly Bar[],
  from: string,
): { closed: DipTrade[]; open: { in: string; soFar: number } | null } {
  const rule = TRACKERS.dip;
  const closes = bars.map((b) => b.close);
  const strength = rsi(closes, rule.rsi);
  const trend: number[] = [];
  for (const c of closes) {
    const before = trend.at(-1);
    trend.push(before === undefined ? c : before + (2 / (rule.trend + 1)) * (c - before));
  }
  const fair = bars.map((_, i) => {
    if (i < rule.average - 1) return null;
    const span = bars.slice(i - rule.average + 1, i + 1);
    const volume = span.reduce((a, b) => a + b.volume, 0);
    if (volume <= 0) return null;
    return span.reduce((a, b) => a + ((b.high + b.low + b.close) / 3) * b.volume, 0) / volume;
  });
  const signal = (i: number) => {
    const s = strength[i] ?? null;
    const f = fair[i] ?? null;
    const c = closes[i] as number;
    const rising = (trend[i] as number) > (trend[i - rule.trendBack] as number);
    return s !== null && s < rule.buyBelow && rising && f !== null && c <= rule.under * f;
  };
  const closed: DipTrade[] = [];
  const first = bars.findIndex((b) => b.date >= from);
  if (first < 0) return { closed, open: null };
  for (let i = Math.max(rule.warmUp, first); i < bars.length - 1; i++) {
    if (!signal(i)) continue;
    const start = bars[i + 1] as Bar;
    let j = i + 1;
    while (j < bars.length && !((strength[j] ?? 0) > rule.sellAbove)) j++;
    const end = bars[Math.min(j, bars.length - 1)] as Bar;
    const result = end.close / start.open - 1 - 2 * rule.cost;
    if (j >= bars.length) return { closed, open: { in: start.date, soFar: result } };
    closed.push({ in: start.date, out: end.date, result });
    // The exit day's own close can't be a new signal (its RSI is over 55), so the search goes on after it.
    i = j;
  }
  return { closed, open: null };
}

export interface TrackerRecord {
  since: string;
  /** Finished breakout sessions, oldest first, once each: result on the account and trades taken. */
  days: { date: string; account: number; trades: number }[];
  /** Sessions the price source had nothing for. */
  missed: string[];
  /** Closed dip trades, oldest first, once each. */
  dips: DipTrade[];
}

const KEY = "qqq-trackers";

export function trackerRecord(ledger: Ledger): TrackerRecord {
  const fresh: TrackerRecord = { since: TRACKERS.since, days: [], missed: [], dips: [] };
  const raw = ledger.getState(KEY);
  // A record that can't be read stops the run (trackerRound says so): it is never started over quietly.
  return raw ? { ...fresh, ...(JSON.parse(raw) as Partial<TrackerRecord>) } : fresh;
}

/** Fewer five-minute bars than this is not a session (an early close has 42). */
const SESSION_BARS = 30;

/** Adds the finished sessions before `today` that aren't recorded yet, and says what is still waiting. */
async function addBreakouts(
  record: TrackerRecord,
  today: string,
  minutes: (symbol: string, date: string) => Promise<readonly MinuteBar[]>,
): Promise<string | null> {
  const done = [record.days.at(-1)?.date, record.missed.at(-1)].filter((d) => d !== undefined).sort();
  const through = done.at(-1);
  const todo: string[] = [];
  let day = through ? nextTradingDay(through) : record.since;
  if (!isTradingDay(day)) day = nextTradingDay(day);
  for (; day < today; day = nextTradingDay(day)) todo.push(day);
  if (todo.length === 0) return null;
  const first = todo[0] as string;
  // The true range needs the session before, and that one's needs the close before it.
  const lead = previousTradingDay(first);
  const sessions = [previousTradingDay(lead), lead, ...todo.slice(0, TRACKERS.maxSessions)];
  let closeBefore: number | null = null;
  let range: number | null = null;
  let empty: string[] = [];
  let trouble: string | null = null;
  for (const date of sessions) {
    let bars: FiveMinuteBar[];
    try {
      bars = fiveMinutes(date, await minutes(TRACKERS.symbol, date));
    } catch (error) {
      trouble = (error as Error).message;
      break;
    }
    if (bars.length < SESSION_BARS) {
      // Nothing yet, or a day the market never opened: only a later session with prices can tell.
      if (date >= first) empty.push(date);
      // An older day's range would put the next stop in the wrong place, so the count starts over.
      closeBefore = null;
      range = null;
      continue;
    }
    if (date >= first && range === null && empty.length === 0) {
      trouble = "no prices for the sessions before";
      break;
    }
    if (date >= first && range === null) {
      // Prices are back after a gap, but the day before still has no true range to measure from.
      empty.push(date);
    } else if (date >= first && range !== null) {
      record.missed.push(...empty);
      empty = [];
      const trades = breakoutDay(bars, range);
      const account = trades.reduce((a, t) => a + t.account, 0);
      record.days.push({ date, account, trades: trades.length });
    }
    const high = Math.max(...bars.map((b) => b.high), closeBefore ?? Number.NEGATIVE_INFINITY);
    const low = Math.min(...bars.map((b) => b.low), closeBefore ?? Number.POSITIVE_INFINITY);
    range = closeBefore === null ? null : high - low;
    closeBefore = (bars.at(-1) as FiveMinuteBar).close;
  }
  const known = new Set([...record.days.map((d) => d.date), ...record.missed]);
  const waiting = todo.filter((d) => !known.has(d)).length;
  if (waiting === 0) return null;
  return `${waiting} session${waiting === 1 ? "" : "s"} still to add${trouble ? ` (${trouble})` : ""}`;
}

const pct = (x: number) => `${x >= 0 ? "+" : ""}${(x * 100).toFixed(1)}%`;
const grow = (xs: readonly number[]) => xs.reduce((a, x) => a * (1 + x), 1) - 1;

/** The deepest fall from a high point, as a positive fraction. */
export function worstFall(xs: readonly number[]): number {
  let value = 1;
  let high = 1;
  let worst = 0;
  for (const x of xs) {
    value *= 1 + x;
    high = Math.max(high, value);
    worst = Math.max(worst, 1 - value / high);
  }
  return worst;
}

export function breakoutLine(record: TrackerRecord, waiting: string | null, held: number | null): string {
  const n = record.days.length;
  const tail = waiting ? ` ${waiting}.` : "";
  if (n === 0) return `Opening breakout: no finished session yet.${tail}`;
  const results = record.days.map((d) => d.account);
  const trades = record.days.reduce((a, d) => a + d.trades, 0);
  const judge =
    n < TRACKERS.breakout.enough
      ? `Too early to judge (${n} of ${TRACKERS.breakout.enough} sessions).`
      : "Enough sessions for a proper look.";
  const beside = held === null ? "" : ` Holding QQQ: ${pct(held)}.`;
  return `Opening breakout: ${pct(grow(results))} after costs over ${n} session${n === 1 ? "" : "s"} and ${trades} trade${trades === 1 ? "" : "s"}, worst fall ${(worstFall(results) * 100).toFixed(1)}%.${beside} ${judge}${tail}`;
}

export function dipLine(record: TrackerRecord, open: { in: string; soFar: number } | null): string {
  const n = record.dips.length;
  const now = open ? ` One trade open since ${open.in}, ${pct(open.soFar)} so far.` : "";
  if (n === 0) return `Daily dip: no closed trade yet.${now}`;
  const results = record.dips.map((d) => d.result);
  const won = results.filter((r) => r > 0).length;
  const judge =
    n < TRACKERS.dip.enough
      ? `Too early to judge (${n} of ${TRACKERS.dip.enough} trades).`
      : "Enough trades for a proper look.";
  return `Daily dip: ${pct(grow(results))} after costs over ${n} closed trade${n === 1 ? "" : "s"}, ${won} won, worst ${pct(Math.min(...results))}.${now} ${judge}`;
}

/**
 * The weekly round: add what finished since the last run and return the QQQ PAPER TRACKERS block. Never
 * throws: a failure is one line, and nothing else is touched.
 */
export async function trackerRound(opts: {
  ledger: Ledger;
  /** Finished daily bars from `start` on, or null when they can't be had. */
  daily: (symbol: string, start: string) => Promise<readonly Bar[] | null>;
  /** One session's minute bars, or null when no minute source is set up. */
  minutes: ((symbol: string, date: string) => Promise<readonly MinuteBar[]>) | null;
  /** Sessions before this day are finished. */
  today: string;
}): Promise<string[]> {
  const { ledger, today } = opts;
  try {
    const record = trackerRecord(ledger);
    const waiting = opts.minutes
      ? await addBreakouts(record, today, opts.minutes)
      : "no minute prices set up";
    let bars: Bar[] | null = null;
    try {
      // The same first day every week, so the averages start from the same place.
      const all = await opts.daily(TRACKERS.symbol, shiftDays(record.since, -500));
      bars = all ? all.filter((b) => b.date < today) : null;
    } catch {
      bars = null;
    }
    let open: { in: string; soFar: number } | null = null;
    if (bars) {
      const run = dipTrades(bars, record.dips.at(-1)?.out ?? record.since);
      record.dips.push(...run.closed);
      open = run.open;
    }
    ledger.setState(KEY, JSON.stringify(record));
    const lastDay = record.days.at(-1)?.date;
    const before = bars?.filter((b) => b.date < record.since).at(-1);
    const end = lastDay ? bars?.find((b) => b.date === lastDay) : undefined;
    const held = before && end ? end.close / before.close - 1 : null;
    return [
      `QQQ PAPER TRACKERS (two rules followed on paper from ${record.since}; they send no alerts and change no picks):`,
      `- ${breakoutLine(record, waiting, held)}`,
      `- ${dipLine(record, open)}${bars ? "" : " No daily prices this run."}`,
    ];
  } catch (error) {
    return [`QQQ PAPER TRACKERS: could not run (${(error as Error).message}); nothing was changed.`];
  }
}
