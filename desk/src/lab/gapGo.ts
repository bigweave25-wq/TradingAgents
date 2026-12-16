import { zonedInstant } from "../core/calendar.ts";
import type { Bar } from "../core/types.ts";
import { bootstrapLowerMean } from "./stats.ts";

/**
 * A lab test of a gap-and-go setup from a trading video: a stock that gaps up 3% or more, sits above
 * its 200-day average, and breaks its pre-market high on twice its normal volume. The stop goes 1%
 * under the day's low, and half comes off early at +1R. Its maker reported a 64% backtest win rate
 * but weak live results, so it has to pass here first. It is lab only: live use needs real-time
 * pre-market data the desk doesn't have, so it never sends an idea.
 */
export const GAP_GO = {
  gapPct: 3,
  smaDays: 200,
  volumeX: 2,
  stopUnderLowPct: 1,
  /** Half comes off at this many R; the stop on the rest moves to the entry. */
  partialR: 1,
  minPrice: 5,
  minAvgVolume: 1_000_000,
  /** At most this many gap days are graded a run (each needs a day of minute bars). */
  maxEvents: 150,
  /** Pass: at least this many trades, and the luck filter's 5th-percentile average R above zero. */
  minTrades: 30,
  /** Harsh costs a side: wide opening spreads on gappers. */
  slippageBps: 30,
  /** Out at 3:45 PM New York at the latest (the desk's 1:45 PM MT out-by). */
  outBy: "15:45",
} as const;

/** One minute with its volume, from 4:00 AM New York (pre-market) to the close. */
export interface VolMinute {
  t: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export interface GapEvent {
  symbol: string;
  date: string;
  prevClose: number;
  open: number;
  avgVolume: number;
}

/** Gap days that fit the setup's daily part (gap, trend, price, volume), most recent last. */
export function findGaps(series: ReadonlyMap<string, readonly Bar[]>, from: string): GapEvent[] {
  const out: GapEvent[] = [];
  for (const [symbol, bars] of series) {
    let sum = 0;
    for (let i = 0; i < bars.length; i++) {
      // sum holds the closes of bars[i - 200 .. i - 1] once i >= 200.
      if (i > GAP_GO.smaDays) sum -= (bars[i - GAP_GO.smaDays - 1] as Bar).close;
      if (i > 0) sum += (bars[i - 1] as Bar).close;
      const day = bars[i] as Bar;
      if (i < GAP_GO.smaDays + 1 || day.date < from) continue;
      const prev = bars[i - 1] as Bar;
      const sma = sum / GAP_GO.smaDays;
      const vols = bars.slice(i - 20, i).map((b) => b.volume);
      const avgVolume = vols.reduce((a, b) => a + b, 0) / vols.length;
      if (prev.close < GAP_GO.minPrice || avgVolume < GAP_GO.minAvgVolume) continue;
      if (!(prev.close > sma)) continue;
      if (day.open / prev.close - 1 < GAP_GO.gapPct / 100) continue;
      out.push({ symbol, date: day.date, prevClose: prev.close, open: day.open, avgVolume });
    }
  }
  return out.sort((a, b) => a.date.localeCompare(b.date) || a.symbol.localeCompare(b.symbol));
}

export interface GapTrade {
  symbol: string;
  date: string;
  r: number;
  why: "stop" | "breakeven" | "close";
}

/**
 * Grades one gap day minute by minute. The entry is the first regular-session minute that trades
 * above the pre-market high once the day's volume so far is twice its normal pace; the fill is the
 * pre-market high, or the minute's open if it opened above it, plus slippage. Null when it never
 * triggers or there was no pre-market trading. Within a minute the stop is assumed to come first.
 */
export function gradeGap(e: GapEvent, minutes: readonly VolMinute[]): GapTrade | null {
  const open = zonedInstant(e.date, "09:30", "America/New_York").getTime();
  const outBy = zonedInstant(e.date, GAP_GO.outBy, "America/New_York").getTime();
  const pre = minutes.filter((m) => new Date(m.t).getTime() < open);
  const day = minutes.filter((m) => {
    const t = new Date(m.t).getTime();
    return t >= open && t < outBy;
  });
  if (pre.length === 0 || day.length === 0) return null;
  const pmHigh = Math.max(...pre.map((m) => m.high));
  const slip = GAP_GO.slippageBps / 10_000;
  let cumVol = 0;
  let low = Infinity;
  let i = 0;
  let fill: number | null = null;
  let stop = 0;
  for (; i < day.length; i++) {
    const m = day[i] as VolMinute;
    cumVol += m.volume;
    low = Math.min(low, m.low);
    const elapsed = (new Date(m.t).getTime() - open) / 60_000 + 1;
    const pace = e.avgVolume * (elapsed / 390);
    if (m.high > pmHigh && cumVol >= GAP_GO.volumeX * pace) {
      fill = Math.max(pmHigh, m.open) * (1 + slip);
      stop = low * (1 - GAP_GO.stopUnderLowPct / 100);
      break;
    }
  }
  if (fill === null) return null;
  const risk = fill - stop;
  if (!(risk > 0)) return null;
  const partial = fill + GAP_GO.partialR * risk;
  let half: number | null = null;
  let level = stop;
  const exitR = (price: number) => (price * (1 - slip) - fill) / risk;
  for (i = i + 1; i < day.length; i++) {
    const m = day[i] as VolMinute;
    if (m.low <= level) {
      const rest = exitR(Math.min(level, m.open));
      return half === null
        ? { symbol: e.symbol, date: e.date, r: rest, why: "stop" }
        : { symbol: e.symbol, date: e.date, r: (half + rest) / 2, why: "breakeven" };
    }
    if (half === null && m.high > partial) {
      half = exitR(partial);
      level = fill;
    }
  }
  const last = day.at(-1) as VolMinute;
  const rest = exitR(last.close);
  return { symbol: e.symbol, date: e.date, r: half === null ? rest : (half + rest) / 2, why: "close" };
}

export interface GapGoResult {
  at: string;
  events: number;
  trades: number;
  winRate: number | null;
  avgR: number | null;
  totalR: number;
  /** The luck filter: the 5th percentile of the average R over 2,000 resamples. */
  luckFloor: number | null;
  verdict: "survived" | "failed" | "too few trades";
  best: GapTrade | null;
  worst: GapTrade | null;
}

export function judgeGapGo(trades: readonly GapTrade[], events: number, at: string): GapGoResult {
  const rs = trades.map((t) => t.r);
  const n = rs.length;
  const totalR = Math.round(rs.reduce((a, b) => a + b, 0) * 100) / 100;
  const avgR = n ? Math.round((totalR / n) * 100) / 100 : null;
  const luckFloor = n >= 2 ? bootstrapLowerMean(rs) : null;
  const sorted = [...trades].sort((a, b) => a.r - b.r);
  return {
    at,
    events,
    trades: n,
    winRate: n ? Math.round((rs.filter((r) => r > 0).length / n) * 100) : null,
    avgR,
    totalR,
    luckFloor: luckFloor === null ? null : Math.round(luckFloor * 100) / 100,
    verdict:
      n < GAP_GO.minTrades ? "too few trades" : luckFloor !== null && luckFloor > 0 ? "survived" : "failed",
    best: sorted.at(-1) ?? null,
    worst: sorted[0] ?? null,
  };
}

/** Runs the whole test: find the gap days, fetch their minutes, grade, judge. */
export async function runGapGo(
  series: ReadonlyMap<string, readonly Bar[]>,
  from: string,
  minutes: (symbol: string, date: string) => Promise<VolMinute[]>,
  now = new Date(),
): Promise<GapGoResult> {
  const events = findGaps(series, from).slice(-GAP_GO.maxEvents);
  const trades: GapTrade[] = [];
  for (const e of events) {
    try {
      const t = gradeGap(e, await minutes(e.symbol, e.date));
      if (t) trades.push(t);
    } catch {
      // A day without minute bars is left out.
    }
  }
  return judgeGapGo(trades, events.length, now.toISOString());
}

const r2 = (r: number) => `${r >= 0 ? "+" : ""}${r.toFixed(2)}R`;

export function gapGoText(g: GapGoResult): string {
  const lines = [
    `GAP-AND-GO LAB TEST (lab only, never alerts): ${g.verdict.toUpperCase()}`,
    `${g.events} gap days found, ${g.trades} triggered. Win rate ${g.winRate ?? "n/a"}% (the video claimed 64%), average ${g.avgR === null ? "n/a" : r2(g.avgR)}, total ${r2(g.totalR)} after harsh costs.`,
    `Luck filter: the worst-case average is ${g.luckFloor === null ? "n/a" : r2(g.luckFloor)}; it must be above zero to survive.`,
  ];
  if (g.best && g.worst)
    lines.push(
      `Best ${g.best.symbol} ${g.best.date} ${r2(g.best.r)}; worst ${g.worst.symbol} ${g.worst.date} ${r2(g.worst.r)}.`,
    );
  lines.push("Even if it survives, live use needs real-time pre-market data the desk doesn't have.");
  return lines.join("\n");
}
