// A stock check: a 0-10 score for any stock, from four plain parts (trend, momentum, news, risk), a
// one-line why, and whether a champion strategy has a setup on it now. It answers /ask in Telegram,
// drives the watch list, and gives each idea in the app its colored breakdown bars. Price data and the
// desk's own catalyst files only; nothing here can trade.
import type { Bar, Recipe } from "../core/types.ts";
import { atr, sma } from "../engine/indicators.ts";
import { runSetup } from "../engine/setups.ts";

export const CHECK_PARTS = ["trend", "momentum", "news", "risk"] as const;
export type CheckPart = (typeof CHECK_PARTS)[number];

/** How much each part moves the score. They add up to 1. */
export const CHECK_WEIGHTS: Record<CheckPart, number> = { trend: 0.35, momentum: 0.3, news: 0.15, risk: 0.2 };

export interface PartReading {
  /** -1 (hurting a lot) to +1 (helping a lot), to two places. 0 is neutral. */
  value: number;
  /** In plain words, for the app and Telegram. */
  why: string;
}

export interface StockCheck {
  symbol: string;
  /** The last finished session the check read. */
  asOf: string;
  /** 0 to 10, to two places. 5 is neutral. */
  score: number;
  parts: Record<CheckPart, PartReading>;
  /** One line: the strongest reasons, helping and hurting. */
  why: string;
  /** A champion strategy's setup on the stock now, if any. */
  setup: {
    strategy: string;
    side: "long" | "short";
    entryLow: number;
    entryHigh: number;
    stop: number;
    target: number;
  } | null;
  /** Set when a short setup was skipped because shorts are off (desk.json shorts.enabled): why. */
  shortsOff?: string;
}

/** What the desk knows about news for the stock, from its catalyst and earnings files. */
export interface NewsInputs {
  /** Days until the next earnings report, when one is known within two weeks. */
  earningsInDays?: number | null;
  /** Open-market insider trades in the last 30 days (Form 4). */
  insiders?: { buys: number; sells: number; netDollars: number } | null;
}

/** Bars needed for a full check: the 50-day average plus a little. */
export const MIN_BARS = 60;

const clamp = (x: number, lo = -1, hi = 1) => Math.max(lo, Math.min(hi, x));
const r2 = (x: number) => Math.round(x * 100) / 100;
const pct = (x: number) => `${x >= 0 ? "+" : ""}${x.toFixed(1)}%`;

function trendPart(bars: readonly Bar[]): PartReading {
  const closes = bars.map((b) => b.close);
  const last = closes.at(-1) as number;
  const s50 = sma(closes, 50) as number;
  const s200 = sma(closes, 200);
  const vs50 = (last - s50) / s50;
  let value = clamp(vs50 / 0.08);
  let why =
    vs50 >= 0
      ? `price is ${Math.abs(vs50 * 100).toFixed(1)}% above its 50-day average`
      : `price is ${Math.abs(vs50 * 100).toFixed(1)}% below its 50-day average`;
  if (s200 !== null) {
    const up = s50 >= s200;
    value = clamp(0.6 * value + (up ? 0.4 : -0.4));
    why += up
      ? ", and the 50-day is above the 200-day (an uptrend)"
      : ", and the 50-day is below the 200-day (a downtrend)";
  }
  return { value: r2(value), why };
}

function momentumPart(bars: readonly Bar[]): PartReading {
  const last = (bars.at(-1) as Bar).close;
  const back = (bars.at(-21) as Bar).close;
  const move = (last - back) / back;
  return { value: r2(clamp(move / 0.12)), why: `${pct(move * 100)} over the last 20 sessions` };
}

function riskPart(bars: readonly Bar[]): PartReading {
  const last = (bars.at(-1) as Bar).close;
  const range = (atr(bars, 14) as number) / last;
  const high = Math.max(...bars.slice(-60).map((b) => b.high));
  const drop = (high - last) / high;
  // A calm stock near its high helps; a wild one far below it hurts.
  const value = clamp(1 - range / 0.03) * 0.6 + clamp(1 - drop / 0.15) * 0.4;
  const swing = `moves about ${(range * 100).toFixed(1)}% a day`;
  const fromHigh = drop < 0.01 ? "at its 3-month high" : `${(drop * 100).toFixed(0)}% below its 3-month high`;
  return { value: r2(clamp(value)), why: `${swing}, ${fromHigh}` };
}

function newsPart(n: NewsInputs): PartReading {
  const bits: string[] = [];
  let value = 0;
  const i = n.insiders;
  if (i && i.buys + i.sells > 0) {
    if (i.netDollars > 0) {
      value += 0.6;
      bits.push(`insiders bought on the open market (${i.buys} buys, ${i.sells} sales in 30 days)`);
    } else if (i.netDollars < 0) {
      value -= 0.3;
      bits.push(`insiders sold on the open market (${i.buys} buys, ${i.sells} sales in 30 days)`);
    }
  }
  const e = n.earningsInDays;
  if (e !== null && e !== undefined && e >= 0 && e <= 14) {
    value -= e <= 3 ? 0.5 : 0.2;
    bits.push(
      e === 0
        ? "earnings today: it can jump either way"
        : `earnings in ${e} day${e === 1 ? "" : "s"}: it can jump either way`,
    );
  }
  return {
    value: r2(clamp(value)),
    why: bits.length ? bits.join("; ") : "no insider trades or earnings the desk tracks",
  };
}

const PART_NAMES: Record<CheckPart, string> = {
  trend: "Trend",
  momentum: "Momentum",
  news: "News",
  risk: "Risk",
};

/** The check, or null when there are too few bars to read a trend. */
export function stockCheck(
  symbol: string,
  bars: readonly Bar[],
  champions: readonly Recipe[] = [],
  news: NewsInputs = {},
  /** Why shorts are off (risk/riskDesk.ts shortsOff), or null: a short setup is then skipped, not shown. */
  noShorts: string | null = null,
): StockCheck | null {
  if (bars.length < MIN_BARS) return null;
  const parts: Record<CheckPart, PartReading> = {
    trend: trendPart(bars),
    momentum: momentumPart(bars),
    news: newsPart(news),
    risk: riskPart(bars),
  };
  const sum = CHECK_PARTS.reduce((s, k) => s + CHECK_WEIGHTS[k] * parts[k].value, 0);
  const score = r2(Math.max(0, Math.min(10, 5 + 5 * sum)));
  const ranked = [...CHECK_PARTS].sort((a, b) => Math.abs(parts[b].value) - Math.abs(parts[a].value));
  const helping = ranked.filter((k) => parts[k].value >= 0.2).slice(0, 2);
  const hurting = ranked.filter((k) => parts[k].value <= -0.2).slice(0, 2);
  const say = (ks: CheckPart[]) =>
    ks.map((k) => `${PART_NAMES[k].toLowerCase()} (${parts[k].why})`).join(" and ");
  const why = [
    helping.length ? `Helping: ${say(helping)}.` : "",
    hurting.length ? `Hurting: ${say(hurting)}.` : "",
    !helping.length && !hurting.length ? "Nothing stands out either way." : "",
  ]
    .filter(Boolean)
    .join(" ");
  let setup: StockCheck["setup"] = null;
  let skippedShort = false;
  for (const recipe of champions) {
    const idea = runSetup(symbol, bars, recipe);
    if (!idea) continue;
    if (noShorts && idea.side === "short") {
      skippedShort = true;
      continue;
    }
    setup = {
      strategy: recipe.name,
      side: idea.side,
      entryLow: idea.entryLow,
      entryHigh: idea.entryHigh,
      stop: idea.stop,
      target: idea.target1,
    };
    break;
  }
  return {
    symbol,
    asOf: (bars.at(-1) as Bar).date,
    score,
    parts,
    why,
    setup,
    ...(skippedShort && noShorts ? { shortsOff: noShorts } : {}),
  };
}

const usd = (x: number) => `$${x.toFixed(2)}`;
const BAR: Record<string, string> = { up: "🟩", down: "🟥", flat: "⬜" };

/** The check as a Telegram message, plain text. */
export function checkText(c: StockCheck): string {
  const lines = [
    `${c.symbol}: ${c.score.toFixed(2)} out of 10 (as of the ${c.asOf} close)`,
    ...CHECK_PARTS.map((k) => {
      const v = c.parts[k].value;
      const mark = v >= 0.2 ? BAR.up : v <= -0.2 ? BAR.down : BAR.flat;
      return `${mark} ${PART_NAMES[k]}: ${c.parts[k].why}`;
    }),
    c.why,
    c.setup
      ? `SETUP NOW (${c.setup.strategy}): ${c.setup.side === "long" ? "buy" : "sell short"} between ${usd(c.setup.entryLow)} and ${usd(c.setup.entryHigh)}, stop ${usd(c.setup.stop)}, target ${usd(c.setup.target)}. It still has to pass the desk's risk checks before it becomes an alert.`
      : c.shortsOff
        ? `No setup now: a short setup fires on it, but ${c.shortsOff}, so the desk won't alert it.`
        : "No setup now: none of the desk's live strategies would trade it today.",
    "Paper only, not advice. Nothing is ordered.",
  ];
  return lines.join("\n");
}
