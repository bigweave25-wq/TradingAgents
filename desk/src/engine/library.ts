import { recipeId } from "../core/config.ts";
import type { Bar, Genes, Recipe, Side } from "../core/types.ts";
import { ruleNeed } from "./customRule.ts";
import { atr } from "./indicators.ts";
import { type Idea, levels, type Setup } from "./levels.ts";

/**
 * The strategy library: popular trading rules written down as plain code before any testing, each a
 * long and a short. The short is the long rule run on the mirror image of the price history (every price
 * turned upside down: 1 / price), so a short is never a loose copy of its long.
 *
 * Every rule reads finished daily bars only, up to and including the last one, and plans the next
 * session (lab/lab.ts checks that by cutting the future off and rerunning). Code sets every entry, stop
 * and target (levels.ts); no AI takes part. Rules that need minute bars (a true first-5-minute break,
 * VWAP from trades) use daily stand-ins here, and their titles say so.
 */

type P = Readonly<Record<string, number>>;

/** Price and volume columns of a window of bars. */
interface Cols {
  o: number[];
  h: number[];
  l: number[];
  c: number[];
  v: number[];
  /** Index of the last bar. */
  t: number;
}

export interface Strategy {
  name: string;
  family: "trend" | "momentum" | "breakout" | "reversion" | "pattern" | "catalyst";
  /** The long rule in plain words. The short is its mirror image. */
  rule: string;
  /** Bars the rule reads. */
  need: number;
  /** Settings that differ from the base genes: hold, entry anchor, exit, stop and targets. */
  genes?: Partial<Genes>;
  params?: P;
  /** The long rule: a score above 0 when it fires, null when it does not. */
  fire(x: Cols, p: P): number | null;
}

// --- Indicators on plain columns, each at index i (default: the last bar). ---

function mean(xs: readonly number[], from: number, to: number): number {
  let s = 0;
  for (let i = from; i <= to; i++) s += xs[i] as number;
  return s / (to - from + 1);
}

/** Simple average of the n values ending at i, or NaN when there are too few. */
export function smaAt(xs: readonly number[], n: number, i = xs.length - 1): number {
  return i - n + 1 < 0 ? Number.NaN : mean(xs, i - n + 1, i);
}

/** Standard deviation of the n values ending at i. */
function sdAt(xs: readonly number[], n: number, i = xs.length - 1): number {
  if (i - n + 1 < 0) return Number.NaN;
  const m = mean(xs, i - n + 1, i);
  let s = 0;
  for (let k = i - n + 1; k <= i; k++) s += ((xs[k] as number) - m) ** 2;
  return Math.sqrt(s / n);
}

/** The whole exponential average series, seeded with the first value. */
export function emaSeries(xs: readonly number[], n: number): number[] {
  const k = 2 / (n + 1);
  const out: number[] = [];
  let e = xs[0] ?? Number.NaN;
  for (const x of xs) {
    e = out.length === 0 ? x : x * k + e * (1 - k);
    out.push(e);
  }
  return out;
}

/** Wilder's RSI series (NaN until n changes are in). */
export function rsiSeries(c: readonly number[], n: number): number[] {
  const out: number[] = new Array(c.length).fill(Number.NaN);
  let gain = 0;
  let loss = 0;
  for (let i = 1; i < c.length; i++) {
    const d = (c[i] as number) - (c[i - 1] as number);
    const up = Math.max(d, 0);
    const down = Math.max(-d, 0);
    if (i <= n) {
      gain += up / n;
      loss += down / n;
      if (i < n) continue;
    } else {
      gain = (gain * (n - 1) + up) / n;
      loss = (loss * (n - 1) + down) / n;
    }
    out[i] = loss === 0 ? 100 : 100 - 100 / (1 + gain / loss);
  }
  return out;
}

const hi = (x: Cols, from: number, to: number) => Math.max(...x.h.slice(Math.max(0, from), to + 1));
const lo = (x: Cols, from: number, to: number) => Math.min(...x.l.slice(Math.max(0, from), to + 1));
const range = (x: Cols, i: number) => (x.h[i] as number) - (x.l[i] as number);
/** Where the close sits in the day's range: 0 at the low, 1 at the high. */
const ibs = (x: Cols, i: number) =>
  range(x, i) > 0 ? ((x.c[i] as number) - (x.l[i] as number)) / range(x, i) : 0.5;

function atrAt(x: Cols, n: number, i = x.t): number {
  if (i < n) return Number.NaN;
  let a = 0;
  for (let k = i - n + 1; k <= i; k++) {
    const prev = x.c[k - 1] as number;
    a += Math.max(range(x, k), Math.abs((x.h[k] as number) - prev), Math.abs((x.l[k] as number) - prev));
  }
  return a / n;
}

/** Stochastic %K: where the close sits in the n-day range, 0 to 100. */
function stochK(x: Cols, n: number, i = x.t): number {
  if (i - n + 1 < 0) return Number.NaN;
  const h = hi(x, i - n + 1, i);
  const l = lo(x, i - n + 1, i);
  return h > l ? (100 * ((x.c[i] as number) - l)) / (h - l) : 50;
}

/** ADX with +DI and -DI, Wilder-smoothed over n. */
function adx(x: Cols, n: number): { adx: number; plus: number; minus: number } | null {
  if (x.t < 3 * n) return null;
  let trS = 0;
  let pS = 0;
  let mS = 0;
  let adxV = 0;
  const dxs: number[] = [];
  for (let i = 1; i <= x.t; i++) {
    const up = (x.h[i] as number) - (x.h[i - 1] as number);
    const down = (x.l[i - 1] as number) - (x.l[i] as number);
    const pdm = up > down && up > 0 ? up : 0;
    const mdm = down > up && down > 0 ? down : 0;
    const prev = x.c[i - 1] as number;
    const tr = Math.max(
      range(x, i),
      Math.abs((x.h[i] as number) - prev),
      Math.abs((x.l[i] as number) - prev),
    );
    if (i <= n) {
      trS += tr;
      pS += pdm;
      mS += mdm;
      if (i < n) continue;
    } else {
      trS = trS - trS / n + tr;
      pS = pS - pS / n + pdm;
      mS = mS - mS / n + mdm;
    }
    const plus = trS > 0 ? (100 * pS) / trS : 0;
    const minus = trS > 0 ? (100 * mS) / trS : 0;
    const dx = plus + minus > 0 ? (100 * Math.abs(plus - minus)) / (plus + minus) : 0;
    dxs.push(dx);
    if (dxs.length === n) adxV = dxs.reduce((a, b) => a + b, 0) / n;
    else if (dxs.length > n) adxV = (adxV * (n - 1) + dx) / n;
  }
  const plus = trS > 0 ? (100 * pS) / trS : 0;
  const minus = trS > 0 ? (100 * mS) / trS : 0;
  return dxs.length >= n ? { adx: adxV, plus, minus } : null;
}

const pos = (x: number) => (Number.isFinite(x) && x > 0 ? Math.round(x * 100) / 100 : 0.01);

// --- The library. Base settings: 1 ATR stop from the far end of the entry, targets at 2R and 3R. ---

const swingRevert: Partial<Genes> = {
  anchor: "open",
  holdDays: 5,
  exit: "time",
  stopAtr: 2,
};

export const STRATEGIES: readonly Strategy[] = [
  {
    name: "donchian-20",
    family: "breakout",
    rule: "closes above the highest high of the 20 days before, and above its 50-day average",
    need: 60,
    fire: (x) => {
      const top = hi(x, x.t - 20, x.t - 1);
      const c = x.c[x.t] as number;
      return c > top && c > smaAt(x.c, 50) ? pos((c - top) / atrAt(x, 14) + 1) : null;
    },
  },
  {
    name: "donchian-55",
    family: "breakout",
    rule: "closes above the highest high of the 55 days before (the turtle breakout), above its 200-day",
    need: 210,
    genes: { holdDays: 5, exit: "trail", stopAtr: 2 },
    fire: (x) => {
      const top = hi(x, x.t - 55, x.t - 1);
      const c = x.c[x.t] as number;
      return c > top && c > smaAt(x.c, 200) ? pos((c - top) / atrAt(x, 14) + 1) : null;
    },
  },
  {
    name: "ma200-breakout",
    family: "trend",
    rule: "closes back above its 200-day average after closing below it, on 1.2x average volume",
    need: 215,
    genes: { holdDays: 5, exit: "trail", stopAtr: 1.5 },
    fire: (x) => {
      const t = x.t;
      const crossed =
        (x.c[t - 1] as number) <= smaAt(x.c, 200, t - 1) && (x.c[t] as number) > smaAt(x.c, 200);
      return crossed && (x.v[t] as number) >= 1.2 * smaAt(x.v, 20, t - 1)
        ? pos((x.v[t] as number) / smaAt(x.v, 20, t - 1))
        : null;
    },
  },
  {
    name: "golden-cross",
    family: "trend",
    rule: "its 50-day average crosses above its 200-day average",
    need: 215,
    genes: { holdDays: 5, exit: "trail", stopAtr: 2 },
    fire: (x) =>
      smaAt(x.c, 50, x.t - 1) <= smaAt(x.c, 200, x.t - 1) && smaAt(x.c, 50) > smaAt(x.c, 200) ? 1 : null,
  },
  {
    name: "ema-cross",
    family: "trend",
    rule: "its 10-day exponential average crosses above its 30-day one, above its 200-day average",
    need: 215,
    genes: { holdDays: 3 },
    fire: (x) => {
      const f = emaSeries(x.c, 10);
      const s = emaSeries(x.c, 30);
      const t = x.t;
      return (f[t - 1] as number) <= (s[t - 1] as number) &&
        (f[t] as number) > (s[t] as number) &&
        (x.c[t] as number) > smaAt(x.c, 200)
        ? 1
        : null;
    },
  },
  {
    name: "macd-cross",
    family: "momentum",
    rule: "MACD (12, 26) crosses above its 9-day signal line while above zero",
    need: 120,
    genes: { holdDays: 3 },
    fire: (x) => {
      const fast = emaSeries(x.c, 12);
      const slow = emaSeries(x.c, 26);
      const macd = fast.map((f, i) => f - (slow[i] as number));
      const sig = emaSeries(macd, 9);
      const t = x.t;
      return (macd[t - 1] as number) <= (sig[t - 1] as number) &&
        (macd[t] as number) > (sig[t] as number) &&
        (macd[t] as number) > 0
        ? pos(((macd[t] as number) - (sig[t] as number)) / atrAt(x, 14) + 1)
        : null;
    },
  },
  {
    name: "momentum-6m",
    family: "momentum",
    rule: "up at least 20% over six months, within 5% of its six-month high, above its 50-day",
    need: 130,
    genes: { holdDays: 5, exit: "trail", stopAtr: 2 },
    params: { minGain: 0.2 },
    fire: (x, p) => {
      const c = x.c[x.t] as number;
      const gain = c / (x.c[x.t - 126] as number) - 1;
      return gain >= (p.minGain ?? 0.2) && c >= 0.95 * hi(x, x.t - 126, x.t) && c > smaAt(x.c, 50)
        ? pos(gain * 10)
        : null;
    },
  },
  {
    name: "roc-burst",
    family: "momentum",
    rule: "up at least 8% in 10 days and closing at a 20-day closing high",
    need: 30,
    fire: (x) => {
      const c = x.c[x.t] as number;
      const roc = c / (x.c[x.t - 10] as number) - 1;
      return roc >= 0.08 && c >= Math.max(...x.c.slice(x.t - 20, x.t)) ? pos(roc * 10) : null;
    },
  },
  {
    name: "high-52w",
    family: "momentum",
    rule: "within 2% of its 52-week high and closing at a new 20-day closing high",
    need: 260,
    genes: { holdDays: 5, exit: "trail", stopAtr: 1.5 },
    fire: (x) => {
      const c = x.c[x.t] as number;
      return c >= 0.98 * hi(x, x.t - 251, x.t) && c > Math.max(...x.c.slice(x.t - 20, x.t)) ? 1 : null;
    },
  },
  {
    name: "adx-pullback",
    family: "trend",
    rule: "a strong trend (ADX 25 or more, buyers ahead) dips to its 20-day exponential average and closes above it",
    need: 120,
    fire: (x) => {
      const a = adx(x, 14);
      const e = emaSeries(x.c, 20)[x.t] as number;
      return a &&
        a.adx >= 25 &&
        a.plus > a.minus &&
        (x.l[x.t] as number) <= e * 1.005 &&
        (x.c[x.t] as number) > e
        ? pos(a.adx / 25)
        : null;
    },
  },
  {
    name: "keltner-breakout",
    family: "breakout",
    rule: "first close above its Keltner channel (20-day exponential average plus 2 ATRs)",
    need: 60,
    fire: (x) => {
      const e = emaSeries(x.c, 20);
      const t = x.t;
      const up = (i: number) => (e[i] as number) + 2 * atrAt(x, 10, i);
      return (x.c[t] as number) > up(t) && (x.c[t - 1] as number) <= up(t - 1) ? 1 : null;
    },
  },
  {
    name: "bb-squeeze",
    family: "breakout",
    rule: "its Bollinger bands were the narrowest of the last 120 days, then it closes above the upper band",
    need: 150,
    fire: (x) => {
      const width = (i: number) => (4 * sdAt(x.c, 20, i)) / smaAt(x.c, 20, i);
      const past: number[] = [];
      for (let i = x.t - 120; i < x.t; i++) past.push(width(i));
      const sorted = [...past].sort((a, b) => a - b);
      const tenth = sorted[Math.floor(sorted.length * 0.1)] as number;
      const upper = smaAt(x.c, 20) + 2 * sdAt(x.c, 20);
      return width(x.t - 1) <= tenth && (x.c[x.t] as number) > upper ? 1 : null;
    },
  },
  {
    name: "nr7-break",
    family: "pattern",
    rule: "the narrowest day of the last 7 (NR7) above its 50-day average: buy a break of its high",
    need: 60,
    fire: (x) => {
      const r = range(x, x.t);
      for (let i = x.t - 6; i < x.t; i++) if (range(x, i) <= r) return null;
      return (x.c[x.t] as number) > smaAt(x.c, 50) ? 1 : null;
    },
  },
  {
    name: "inside-day",
    family: "pattern",
    rule: "an inside day (inside yesterday's range) in an uptrend (above its 50-day, the 50 above the 200)",
    need: 210,
    fire: (x) => {
      const t = x.t;
      const inside =
        (x.h[t] as number) <= (x.h[t - 1] as number) && (x.l[t] as number) >= (x.l[t - 1] as number);
      return inside && (x.c[t] as number) > smaAt(x.c, 50) && smaAt(x.c, 50) > smaAt(x.c, 200) ? 1 : null;
    },
  },
  {
    name: "wide-range-close",
    family: "momentum",
    rule: "a day 1.8 ATRs wide that closes in its top 10%, above its 50-day average",
    need: 60,
    fire: (x) => {
      const a = atrAt(x, 14, x.t - 1);
      return range(x, x.t) >= 1.8 * a && ibs(x, x.t) >= 0.9 && (x.c[x.t] as number) > smaAt(x.c, 50)
        ? pos(range(x, x.t) / a)
        : null;
    },
  },
  {
    name: "volume-breakout",
    family: "breakout",
    rule: "closes above its 20-day high on at least twice its average volume",
    need: 30,
    fire: (x) => {
      const surge = (x.v[x.t] as number) / smaAt(x.v, 20, x.t - 1);
      return (x.c[x.t] as number) > hi(x, x.t - 20, x.t - 1) && surge >= 2 ? pos(surge) : null;
    },
  },
  {
    name: "gap-and-go",
    family: "catalyst",
    rule: "day 2 of a gap-and-go: gapped up 4% or more on twice the volume and closed strong; buy a break of the high (daily stand-in: the first-5-minute version needs minute bars)",
    need: 30,
    fire: (x) => {
      const t = x.t;
      const gap = (x.o[t] as number) / (x.c[t - 1] as number) - 1;
      const surge = (x.v[t] as number) / smaAt(x.v, 20, t - 1);
      return gap >= 0.04 && surge >= 2 && (x.c[t] as number) >= (x.o[t] as number) && ibs(x, t) >= 0.7
        ? pos(gap * 10 + surge)
        : null;
    },
  },
  {
    name: "news-catalyst",
    family: "catalyst",
    rule: "day 2 after a likely news day: gapped 6% or more on three times the volume and held the gap (gap and volume stand in for the news; the live desk reads the actual headlines)",
    need: 30,
    genes: { holdDays: 3 },
    fire: (x) => {
      const t = x.t;
      const gap = (x.o[t] as number) / (x.c[t - 1] as number) - 1;
      const surge = (x.v[t] as number) / smaAt(x.v, 20, t - 1);
      return gap >= 0.06 && surge >= 3 && (x.c[t] as number) > (x.c[t - 1] as number)
        ? pos(gap * 10 + surge)
        : null;
    },
  },
  {
    name: "vwap-reclaim",
    family: "pattern",
    rule: "closed below its VWAP yesterday and back above it today, above its 50-day (VWAP stand-in from daily bars: the high, low and close averaged)",
    need: 60,
    fire: (x) => {
      const t = x.t;
      const tp = (i: number) => ((x.h[i] as number) + (x.l[i] as number) + (x.c[i] as number)) / 3;
      return (x.c[t - 1] as number) < tp(t - 1) &&
        (x.c[t] as number) > tp(t) &&
        (x.c[t] as number) > tp(t - 1) &&
        (x.c[t] as number) > smaAt(x.c, 50)
        ? 1
        : null;
    },
  },
  {
    name: "first-pullback",
    family: "momentum",
    rule: "after a 10% run in 10 days, the first two-day pullback that holds its 20-day exponential average",
    need: 40,
    fire: (x) => {
      const t = x.t;
      const run = (x.c[t - 2] as number) / (x.c[t - 12] as number) - 1;
      const e = emaSeries(x.c, 20)[t] as number;
      return run >= 0.1 &&
        (x.c[t] as number) < (x.c[t - 1] as number) &&
        (x.c[t - 1] as number) < (x.c[t - 2] as number) &&
        (x.c[t] as number) > e
        ? pos(run * 10)
        : null;
    },
  },
  {
    name: "rsi2-bounce",
    family: "reversion",
    rule: "2-day RSI at 10 or below while above its 200-day average (Connors); buy the open, out after 5 days",
    need: 210,
    genes: swingRevert,
    params: { rsiBelow: 10 },
    fire: (x, p) => {
      const r = rsiSeries(x.c, 2)[x.t] as number;
      return r <= (p.rsiBelow ?? 10) && (x.c[x.t] as number) > smaAt(x.c, 200)
        ? pos((p.rsiBelow ?? 10) - r + 1)
        : null;
    },
  },
  {
    name: "rsi14-cross",
    family: "reversion",
    rule: "14-day RSI climbs back above 30 while above its 200-day average",
    need: 210,
    genes: { holdDays: 5, exit: "time", stopAtr: 2 },
    fire: (x) => {
      const r = rsiSeries(x.c, 14);
      return (r[x.t - 1] as number) < 30 && (r[x.t] as number) >= 30 && (x.c[x.t] as number) > smaAt(x.c, 200)
        ? 1
        : null;
    },
  },
  {
    name: "bb-lower",
    family: "reversion",
    rule: "closes below its lower Bollinger band (20 days, 2 deviations) while above its 200-day",
    need: 210,
    genes: swingRevert,
    fire: (x) => {
      const lower = smaAt(x.c, 20) - 2 * sdAt(x.c, 20);
      return (x.c[x.t] as number) < lower && (x.c[x.t] as number) > smaAt(x.c, 200) ? 1 : null;
    },
  },
  {
    name: "three-down",
    family: "reversion",
    rule: "three lower closes in a row while above its 200-day average",
    need: 210,
    genes: swingRevert,
    fire: (x) => {
      const t = x.t;
      const c = x.c;
      return (c[t] as number) < (c[t - 1] as number) &&
        (c[t - 1] as number) < (c[t - 2] as number) &&
        (c[t - 2] as number) < (c[t - 3] as number) &&
        (c[t] as number) > smaAt(c, 200)
        ? 1
        : null;
    },
  },
  {
    name: "ibs-low",
    family: "reversion",
    rule: "closes in the bottom 15% of its day's range while above its 200-day average",
    need: 210,
    genes: { ...swingRevert, holdDays: 3 },
    fire: (x) =>
      ibs(x, x.t) <= 0.15 && (x.c[x.t] as number) > smaAt(x.c, 200) ? pos(1 - ibs(x, x.t)) : null,
  },
  {
    name: "stoch-cross",
    family: "reversion",
    rule: "14-day stochastic climbs back above 20 while above its 200-day average",
    need: 210,
    genes: { holdDays: 5, exit: "time", stopAtr: 2 },
    fire: (x) =>
      stochK(x, 14, x.t - 1) < 20 && stochK(x, 14) >= 20 && (x.c[x.t] as number) > smaAt(x.c, 200) ? 1 : null,
  },
  {
    name: "williams-r",
    family: "reversion",
    rule: "10-day Williams %R was at -90 or lower and climbs above -80, above its 200-day average",
    need: 210,
    genes: { holdDays: 3, exit: "time", stopAtr: 2 },
    fire: (x) => {
      const wr = (i: number) => stochK(x, 10, i) - 100;
      return wr(x.t - 1) <= -90 && wr(x.t) > -80 && (x.c[x.t] as number) > smaAt(x.c, 200) ? 1 : null;
    },
  },
  {
    name: "turtle-soup",
    family: "reversion",
    rule: "a failed breakdown: trades below its 20-day low, then closes back above it",
    need: 30,
    genes: { holdDays: 3 },
    fire: (x) => {
      const floor = lo(x, x.t - 20, x.t - 1);
      return (x.l[x.t] as number) < floor && (x.c[x.t] as number) > floor ? 1 : null;
    },
  },
  {
    name: "ma-pullback",
    family: "trend",
    rule: "in a stacked uptrend (20-day over 50-day over 200-day) it dips to its 20-day average and closes above it",
    need: 210,
    genes: { holdDays: 3 },
    fire: (x) => {
      const s20 = smaAt(x.c, 20);
      return s20 > smaAt(x.c, 50) &&
        smaAt(x.c, 50) > smaAt(x.c, 200) &&
        (x.l[x.t] as number) <= s20 &&
        (x.c[x.t] as number) > s20
        ? 1
        : null;
    },
  },
  {
    name: "zscore-revert",
    family: "reversion",
    rule: "closes two standard deviations under its 20-day average while above its 200-day average",
    need: 210,
    genes: swingRevert,
    fire: (x) => {
      const z = ((x.c[x.t] as number) - smaAt(x.c, 20)) / sdAt(x.c, 20);
      return z <= -2 && (x.c[x.t] as number) > smaAt(x.c, 200) ? pos(-z) : null;
    },
  },
];

const BY_NAME = new Map(STRATEGIES.map((s) => [s.name, s]));

/** The rule, if `setup` names a library strategy. */
export const strategy = (setup: string): Strategy | undefined => BY_NAME.get(setup);

/** Bars a recipe's setup reads (a team needs the most any member needs). */
export function needOf(recipe: Recipe): number {
  const g = recipe.genes;
  if (g.rule) return Math.max(ruleNeed(g.rule), g.atrPeriod + 1, 20) + 1;
  const names = g.team ?? [g.setup];
  const lib = Math.max(0, ...names.map((n) => BY_NAME.get(n)?.need ?? 0));
  return Math.max(lib, g.trendSlow, g.atrPeriod + 1, g.breakoutLookback, 20) + 1;
}

/** The mirror image of a price history: every price turned upside down, so a fall reads as a rise. */
export function mirror(bars: readonly Bar[]): Bar[] {
  return bars.map((b) => ({
    date: b.date,
    open: 1 / b.open,
    high: 1 / b.low,
    low: 1 / b.high,
    close: 1 / b.close,
    volume: b.volume,
  }));
}

function cols(bars: readonly Bar[]): Cols {
  return {
    o: bars.map((b) => b.open),
    h: bars.map((b) => b.high),
    l: bars.map((b) => b.low),
    c: bars.map((b) => b.close),
    v: bars.map((b) => b.volume),
    t: bars.length - 1,
  };
}

/** A crypto pair trades in any size at any price: the share-price and share-volume floors don't apply. */
const isPair = (symbol: string) => symbol.includes("/");

function librarySetup(s: Strategy): Setup {
  return (symbol, bars, recipe) => {
    if (bars.length < s.need + 1) return null;
    const g = recipe.genes;
    const window = bars.slice(-(s.need + 1));
    const last = window.at(-1) as Bar;
    if (!(last.close > 0) || window.some((b) => !(b.low > 0))) return null;
    const avgVolume = window.slice(-20).reduce((a, b) => a + b.volume, 0) / 20;
    if (!isPair(symbol) && (last.close < g.minPrice || avgVolume < g.minAvgVolume)) return null;
    const view = g.side === "long" ? window : mirror(window);
    const score = s.fire(cols(view), { ...s.params, ...g.params });
    if (score === null) return null;
    const range = atr(window, g.atrPeriod);
    if (range === null || !(range > 0)) return null;
    const side = g.side === "long" ? "" : " (mirror image, for the short)";
    return levels(symbol, recipe, last, range, avgVolume, score, { why: `${s.name}${side}: ${s.rule}` });
  };
}

export const LIBRARY_SETUPS: Readonly<Record<string, Setup>> = Object.fromEntries(
  STRATEGIES.map((s) => [s.name, librarySetup(s)]),
);

/**
 * A team-up: every member strategy must fire on the same stock, the same side and the same day. The
 * levels come from the first member, under the team's own hold, entry and exit settings.
 */
export function teamSetup(
  symbol: string,
  bars: readonly Bar[],
  recipe: Recipe,
  registry: Readonly<Record<string, Setup>>,
): Idea | null {
  const members = recipe.genes.team ?? [];
  if (members.length < 2) return null;
  const ideas: Idea[] = [];
  for (const name of members) {
    const setup = registry[name];
    if (!setup || name === "team") return null;
    const idea = setup(symbol, bars, { ...recipe, genes: { ...recipe.genes, setup: name } });
    if (!idea) return null;
    ideas.push(idea);
  }
  const lead = ideas[0] as Idea;
  return {
    ...lead,
    recipeId: recipe.id,
    score: Math.round(ideas.reduce((s, i) => s + i.score, 0) * 100) / 100,
    why: `team of ${members.join(" + ")}, all firing: ${ideas.map((i) => i.why.split(":")[0]).join("; ")}`,
  };
}

/** The base settings every library recipe starts from. */
export const BASE_GENES: Omit<Genes, "setup" | "side"> = {
  trendFast: 20,
  trendSlow: 50,
  breakoutLookback: 20,
  nearExtremePct: 3,
  atrPeriod: 14,
  entryBufferAtr: 0.05,
  entryRangeAtr: 0.1,
  stopAtr: 1,
  target1R: 2,
  target2R: 3,
  minPrice: 5,
  minAvgVolume: 1_000_000,
};

/** A library strategy as a recipe for one side. */
export function libraryRecipe(s: Strategy, side: Side, extra: Partial<Genes> = {}, suffix = ""): Recipe {
  const genes: Genes = {
    ...BASE_GENES,
    ...s.genes,
    ...extra,
    setup: s.name,
    side,
    ...(s.params || extra.params ? { params: { ...s.params, ...extra.params } } : {}),
  };
  const name = `lab-${s.name}-${side}${suffix}`;
  return {
    id: recipeId(name, genes),
    name,
    agent: "lab",
    status: "challenger",
    horizon: "day",
    description: `Strategy library: ${s.rule}${side === "short" ? " (the mirror image, for shorts)" : ""}.`,
    genes,
  };
}

/** Every library strategy, long and short. */
export function libraryRecipes(): Recipe[] {
  return STRATEGIES.flatMap((s) => [libraryRecipe(s, "long"), libraryRecipe(s, "short")]);
}

/** A team-up of two or more library recipes on the same side, under the first member's settings. */
export function teamRecipe(members: readonly Recipe[]): Recipe {
  const lead = members[0] as Recipe;
  const team = members.map((m) => m.genes.setup);
  const genes: Genes = { ...lead.genes, setup: "team", team };
  const name = `lab-team-${team.join("+")}-${lead.genes.side}`;
  return {
    id: recipeId(name, genes),
    name,
    agent: "lab",
    status: "challenger",
    horizon: "day",
    description: `Team-up: ${team.join(" and ")} must all fire on the same stock and day (${lead.genes.side}).`,
    genes,
  };
}
