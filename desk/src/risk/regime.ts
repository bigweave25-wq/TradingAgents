import type { Bar } from "../core/types.ts";

/**
 * Hank, market mood, version 0: is SPY above or below its long average? Below it, the desk takes no new
 * longs. A plain rule, so it can be replayed in the lab exactly as it runs live.
 */
export interface Regime {
  symbol: string;
  date: string;
  close: number;
  average: number;
  days: number;
  /** "up": closed at or above the average. "down": below it. */
  trend: "up" | "down";
}

/** The regime as of the last bar on or before `date`, or null without enough history. */
export function regimeOn(symbol: string, bars: readonly Bar[], days: number, date: string): Regime | null {
  let end = bars.length;
  while (end > 0 && (bars[end - 1] as Bar).date > date) end--;
  if (end < days) return null;
  const window = bars.slice(end - days, end);
  const average = window.reduce((sum, b) => sum + b.close, 0) / days;
  const last = window[window.length - 1] as Bar;
  return {
    symbol,
    date: last.date,
    close: last.close,
    average: Math.round(average * 100) / 100,
    days,
    trend: last.close >= average ? "up" : "down",
  };
}

/** Why a trade on this side is refused in this regime, or null. Only longs are held back. */
export function regimeVeto(side: "long" | "short", regime: Regime): string | null {
  if (side !== "long" || regime.trend === "up") return null;
  return `${regime.symbol} closed $${regime.close.toFixed(2)}, under its ${regime.days}-day average $${regime.average.toFixed(2)}: no new longs`;
}

/** One line for the alert. */
export function regimeLine(regime: Regime): string {
  const where = regime.trend === "up" ? "above" : "below";
  return `${regime.symbol} is ${where} its ${regime.days}-day average ($${regime.close.toFixed(2)} vs $${regime.average.toFixed(2)})`;
}
