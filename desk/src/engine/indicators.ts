import type { Bar } from "../core/types.ts";

/** Simple moving average of the last `n` values, or null when there are too few. */
export function sma(values: readonly number[], n: number): number | null {
  if (n <= 0 || values.length < n) return null;
  let sum = 0;
  for (let i = values.length - n; i < values.length; i++) sum += values[i] as number;
  return sum / n;
}

/** Average True Range over the last `n` bars, Wilder-smoothed, or null when there are too few. */
export function atr(bars: readonly Bar[], n: number): number | null {
  if (n <= 0 || bars.length < n + 1) return null;
  const tr: number[] = [];
  for (let i = 1; i < bars.length; i++) {
    const bar = bars[i] as Bar;
    const prevClose = (bars[i - 1] as Bar).close;
    tr.push(Math.max(bar.high - bar.low, Math.abs(bar.high - prevClose), Math.abs(bar.low - prevClose)));
  }
  let value = 0;
  for (let i = 0; i < n; i++) value += tr[i] as number;
  value /= n;
  for (let i = n; i < tr.length; i++) value = (value * (n - 1) + (tr[i] as number)) / n;
  return value;
}

export function highestHigh(bars: readonly Bar[], n: number): number {
  return Math.max(...bars.slice(-n).map((b) => b.high));
}

export function lowestLow(bars: readonly Bar[], n: number): number {
  return Math.min(...bars.slice(-n).map((b) => b.low));
}
