import type { Bar, Proposal } from "../core/types.ts";

/**
 * Hank, market mood: the trend dial. SPY against its long average tilts the desk. Above it, longs come
 * first. Below it the desk leans into the downside instead of sitting in cash: shorts come first, longs
 * are cut to one a day at half size, and the strongest setups on the trend's side carry an options idea
 * (a put below, a call above) that is shown but never graded or sized until there is options data to test
 * it. A plain rule, so it can be replayed in the lab exactly as it runs live.
 */
export interface Regime {
  symbol: string;
  date: string;
  close: number;
  average: number;
  days: number;
  /** "up" or "down", with a buffer: it turns only when the close is BUFFER beyond the average. */
  trend: "up" | "down";
}

/** The dial turns only when SPY closes this far past its average, so it doesn't flip-flop around it. */
export const TREND_BUFFER = 0.02;
/** Below the trend: at most this many long alerts a day, each at this share of its usual size. */
export const LONGS_BELOW_TREND = 1;
export const LONG_SIZE_BELOW_TREND = 0.5;

/** The dial's setting on every date with enough history, in one pass (for replays). */
export function trendSeries(bars: readonly Bar[], days: number): Map<string, "up" | "down"> {
  const out = new Map<string, "up" | "down">();
  let sum = 0;
  let trend: "up" | "down" | null = null;
  for (let i = 0; i < bars.length; i++) {
    sum += (bars[i] as Bar).close;
    if (i >= days) sum -= (bars[i - days] as Bar).close;
    if (i < days - 1) continue;
    const average = sum / days;
    const close = (bars[i] as Bar).close;
    if (trend === null) trend = close >= average ? "up" : "down";
    else if (trend === "up" && close < average * (1 - TREND_BUFFER)) trend = "down";
    else if (trend === "down" && close > average * (1 + TREND_BUFFER)) trend = "up";
    out.set((bars[i] as Bar).date, trend);
  }
  return out;
}

/**
 * The three-step dial, lab only: "caution" while the two-step dial hasn't turned yet but SPY is on the
 * wrong side of its average (an uptrend that dipped under it, or a downtrend that climbed back over it).
 * In caution neither side goes first and longs are sized down, with no daily cap. Live alerts keep the
 * two-step dial until `npm run desk -- dial-test` shows this one doing better (src/lab/dialTest.ts).
 */
export type Dial3 = "up" | "caution" | "down";

export function threeStepSeries(bars: readonly Bar[], days: number): Map<string, Dial3> {
  const two = trendSeries(bars, days);
  const out = new Map<string, Dial3>();
  let sum = 0;
  for (let i = 0; i < bars.length; i++) {
    const bar = bars[i] as Bar;
    sum += bar.close;
    if (i >= days) sum -= (bars[i - days] as Bar).close;
    const trend = two.get(bar.date);
    if (!trend) continue;
    const average = sum / days;
    const against = trend === "up" ? bar.close < average : bar.close > average;
    out.set(bar.date, against ? "caution" : trend);
  }
  return out;
}

/** The regime as of the last bar on or before `date`, or null without enough history. */
export function regimeOn(symbol: string, bars: readonly Bar[], days: number, date: string): Regime | null {
  let end = bars.length;
  while (end > 0 && (bars[end - 1] as Bar).date > date) end--;
  if (end < days) return null;
  // Walk the dial forward so it carries its state, like a thermostat. Prefix sums keep it quick.
  const sums = [0];
  for (let i = 0; i < end; i++) sums.push((sums[i] as number) + (bars[i] as Bar).close);
  let trend: "up" | "down" | null = null;
  let average = 0;
  for (let i = days - 1; i < end; i++) {
    average = ((sums[i + 1] as number) - (sums[i + 1 - days] as number)) / days;
    const close = (bars[i] as Bar).close;
    if (trend === null) trend = close >= average ? "up" : "down";
    else if (trend === "up" && close < average * (1 - TREND_BUFFER)) trend = "down";
    else if (trend === "down" && close > average * (1 + TREND_BUFFER)) trend = "up";
  }
  const last = bars[end - 1] as Bar;
  return {
    symbol,
    date: last.date,
    close: last.close,
    average: Math.round(average * 100) / 100,
    days,
    trend: trend ?? "up",
  };
}

/**
 * Why a trade on this side is refused in this regime, or null. Below the trend a long is allowed only while
 * the day's longs are under LONGS_BELOW_TREND (and it is sized down: see trendSize).
 */
export function regimeVeto(side: "long" | "short", regime: Regime, longsToday = 0): string | null {
  if (side !== "long" || regime.trend === "up") return null;
  if (longsToday < LONGS_BELOW_TREND) return null;
  return `${regime.symbol} closed $${regime.close.toFixed(2)}, in a downtrend under its ${regime.days}-day average $${regime.average.toFixed(2)}: ${LONGS_BELOW_TREND} long a day at most, and today's is out`;
}

/**
 * The swing rule: no swing long at all unless the trend is up. A position held overnight against the
 * market's trend has no day-trade budget to cap it, so unlike day trades none is allowed.
 */
export function swingRegimeVeto(side: "long" | "short", regime: Regime): string | null {
  if (side !== "long" || regime.trend === "up") return null;
  return `${regime.symbol} closed $${regime.close.toFixed(2)}, ${regime.trend === "down" ? "in a downtrend under" : "near"} its ${regime.days}-day average $${regime.average.toFixed(2)}: no swing longs until the trend is up`;
}

/** The share of normal size for this side: a long against a downtrend is cut. */
export function trendSize(side: "long" | "short", regime: Regime | null): number {
  return regime && regime.trend === "down" && side === "long" ? LONG_SIZE_BELOW_TREND : 1;
}

/** Ideas on the trend's side first (shorts below it, longs above), keeping the order within each side. */
export function trendFirst<T extends { side: "long" | "short" }>(
  ideas: readonly T[],
  regime: Regime | null,
): T[] {
  if (!regime) return [...ideas];
  const favored = regime.trend === "up" ? "long" : "short";
  return [...ideas.filter((i) => i.side === favored), ...ideas.filter((i) => i.side !== favored)];
}

/**
 * An options idea for the strongest setups on the trend's side: a put on a short below the trend, a call on
 * a long above it, when the plan offers at least 3R. Shown only: UNPROVEN, never graded, sized or counted
 * toward the money gate, since testing options needs paid data.
 */
export function optionsIdea(
  p: Pick<Proposal, "side" | "entryLow" | "entryHigh" | "stop" | "target1">,
  regime: Regime | null,
): string | null {
  if (!regime) return null;
  const withTrend =
    (p.side === "short" && regime.trend === "down") || (p.side === "long" && regime.trend === "up");
  if (!withTrend) return null;
  const far = p.side === "long" ? p.entryHigh : p.entryLow;
  const risk = Math.abs(far - p.stop);
  if (!(risk > 0) || Math.abs(p.target1 - far) < 3 * risk) return null;
  const kind = p.side === "short" ? "put" : "call";
  return `OPTIONS IDEA (UNPROVEN: not graded, sized or counted): instead of the ${p.side === "short" ? "short" : "shares"}, a ${kind} 30 to 45 days out with a strike near $${far.toFixed(2)}. Risk only the premium you can lose in full.`;
}

/** One line for the alert. */
export function regimeLine(regime: Regime): string {
  const where = regime.trend === "up" ? "uptrend: longs first" : "downtrend: shorts first, longs cut";
  return `${regime.symbol} ${where} (the ${regime.days}-day average $${regime.average.toFixed(2)}, last $${regime.close.toFixed(2)})`;
}
