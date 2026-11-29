import { atr, highestHigh, lowestLow, sma } from "./indicators.ts";
import type { Alert, Bar, Settings, Side } from "./types.ts";

/** A plan for the next session, before it is given an id and a time. */
export type Plan = Omit<Alert, "id" | "createdAt">;

const round = (x: number) => Math.round(x * 100) / 100;

/** Shares to buy or short so that entry-to-stop loses `riskPerTradePct` of the account, without leverage. */
export function positionSize(entry: number, stop: number, s: Settings): number {
  const risk = Math.abs(entry - stop);
  if (risk <= 0 || entry <= 0) return 0;
  const byRisk = Math.floor((s.accountSize * s.riskPerTradePct) / 100 / risk);
  const byCash = Math.floor(s.accountSize / entry);
  return Math.max(0, Math.min(byRisk, byCash));
}

/**
 * Looks at the completed bars up to and including the last one, and returns a day trade plan for the
 * session after it, or null. It uses only those bars, so the backtest cannot see the future.
 *
 * Setups:
 * - breakout long: an uptrend (close > fast SMA > slow SMA) closing near its N-day high. Buy if price
 *   trades above yesterday's high.
 * - breakdown short: the mirror image. Short if price trades below yesterday's low.
 * The stop is `stopAtr` ATRs from the entry and the target `targetR` times that distance.
 */
export function findSetup(symbol: string, bars: readonly Bar[], s: Settings): Plan | null {
  const need = Math.max(s.trendSlow, s.atrPeriod + 1, s.breakoutLookback, 20);
  if (bars.length < need) return null;
  const last = bars[bars.length - 1] as Bar;
  const closes = bars.map((b) => b.close);
  const fast = sma(closes, s.trendFast);
  const slow = sma(closes, s.trendSlow);
  const range = atr(bars, s.atrPeriod);
  const avgVolume = sma(
    bars.map((b) => b.volume),
    20,
  );
  if (fast === null || slow === null || range === null || avgVolume === null || range <= 0) return null;
  if (last.close < s.minPrice || avgVolume < s.minAvgVolume) return null;

  const candidates: Plan[] = [];
  const near = s.nearExtremePct / 100;

  if (s.sides.includes("long") && last.close > fast && fast > slow) {
    const high = highestHigh(bars, s.breakoutLookback);
    if (last.close >= high * (1 - near)) {
      const entry = round(last.high + s.entryBufferAtr * range);
      const stop = round(entry - s.stopAtr * range);
      const target = round(entry + s.targetR * (entry - stop));
      candidates.push(
        plan(symbol, "long", "breakout", last, entry, stop, target, range, (last.close - slow) / range, s, {
          extreme: high,
          fast,
          slow,
        }),
      );
    }
  }

  if (s.sides.includes("short") && last.close < fast && fast < slow) {
    const low = lowestLow(bars, s.breakoutLookback);
    if (last.close <= low * (1 + near)) {
      const entry = round(last.low - s.entryBufferAtr * range);
      const stop = round(entry + s.stopAtr * range);
      const target = round(entry - s.targetR * (stop - entry));
      candidates.push(
        plan(symbol, "short", "breakdown", last, entry, stop, target, range, (slow - last.close) / range, s, {
          extreme: low,
          fast,
          slow,
        }),
      );
    }
  }

  // Both cannot hold at once (the trend filters exclude each other), but keep the stronger to be safe.
  candidates.sort((a, b) => b.score - a.score);
  return candidates[0] ?? null;
}

function plan(
  symbol: string,
  side: Side,
  setup: string,
  last: Bar,
  entry: number,
  stop: number,
  target: number,
  range: number,
  score: number,
  s: Settings,
  ctx: { extreme: number; fast: number; slow: number },
): Plan {
  const word = side === "long" ? "high" : "low";
  const trend = side === "long" ? "above" : "below";
  return {
    symbol,
    side,
    setup,
    basedOn: last.date,
    entry,
    stop,
    target,
    atr: round(range),
    lastClose: last.close,
    score: Math.round(score * 100) / 100,
    shares: positionSize(entry, stop, s),
    reason:
      `close ${last.close.toFixed(2)} is ${trend} the ${s.trendFast}d (${ctx.fast.toFixed(2)}) and ` +
      `${s.trendSlow}d (${ctx.slow.toFixed(2)}) averages, near its ${s.breakoutLookback}d ${word} ` +
      `${ctx.extreme.toFixed(2)}; ATR ${range.toFixed(2)}`,
  };
}
