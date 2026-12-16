import { completedBars } from "../core/clock.ts";
import type { Ledger } from "../core/db.ts";
import type { Bar } from "../core/types.ts";
import { type DailyBarsProvider, DataError } from "../data/provider.ts";
import { type Dial3, TREND_BUFFER } from "./regime.ts";

/**
 * The market mood each idea was made in: the trend dial (up, caution or down, the three-step dial from
 * regime.ts) crossed with how wild the market is (calm, normal or wild). Wildness is SPY's 20-day ATR as a
 * share of its price, ranked against its own last year: the bottom third is calm, the top third wild.
 *
 * One pure function from bars, so the live scans, the back-fill and the lab all tag the same way. Only bars
 * up to the signal day are read: a mood never knows what came after it. And only a fixed stretch of them:
 * the ATR is ranked against exactly MOOD.lookback days, and the trend dial (which carries its state like a
 * thermostat) is walked forward from MOOD.trendWarmup sessions before the day, never from wherever the bars
 * happen to start. So a day's mood is the same whether the bars reach back one year (what a live scan gets
 * by default) or five (the lab); with less than that stretch, it is unknown rather than a different label.
 */
export type Vol = "calm" | "normal" | "wild";
export type MoodLabel = `${Dial3}-${Vol}`;

export interface Mood {
  /** The SPY bar the mood was read from (the signal day, or the last trading day before it). */
  date: string;
  trend: Dial3;
  vol: Vol;
  label: MoodLabel;
  /** SPY's 20-day ATR in percent of its close. */
  atrPct: number;
  /** Where that sits in its trailing year, 0 to 1. */
  rank: number;
}

export const MOOD = {
  /** Days in the ATR. */
  atrDays: 20,
  /** The trailing history the ATR is ranked against: exactly a year of sessions. */
  lookback: 252,
  /** Sessions the trend dial is walked forward over before the day it is read on. */
  trendWarmup: 250,
  /** Rank at or below this is calm; above `wildAbove` is wild. */
  calmUpTo: 1 / 3,
  wildAbove: 2 / 3,
  /** A signal day this many calendar days past the last SPY bar is too far to read a mood for. */
  maxGapDays: 6,
  /** Cells in the mood report with fewer graded trades than this say "too few". */
  minCell: 15,
} as const;

export const TRENDS: readonly Dial3[] = ["up", "caution", "down"];
export const VOLS: readonly Vol[] = ["calm", "normal", "wild"];
/** Every mood label, in reading order. */
export const MOOD_LABELS: readonly MoodLabel[] = TRENDS.flatMap((t) =>
  VOLS.map((v) => `${t}-${v}` as MoodLabel),
);

/**
 * The ATR of the last `days` true ranges, in percent of the close, on every date with enough bars. Each
 * day's window is summed afresh (no running total), so the number is the same to the last bit whichever
 * bar the series starts from.
 */
export function atrPctSeries(
  bars: readonly Bar[],
  days: number = MOOD.atrDays,
): { date: string; pct: number }[] {
  const out: { date: string; pct: number }[] = [];
  const ranges: number[] = [];
  for (let i = 1; i < bars.length; i++) {
    const b = bars[i] as Bar;
    const prev = (bars[i - 1] as Bar).close;
    ranges.push(Math.max(b.high - b.low, Math.abs(b.high - prev), Math.abs(b.low - prev)));
    if (ranges.length < days || b.close <= 0) continue;
    let sum = 0;
    for (let k = ranges.length - days; k < ranges.length; k++) sum += ranges[k] as number;
    out.push({ date: b.date, pct: ((sum / days) * 100) / b.close });
  }
  return out;
}

export function volOf(rank: number): Vol {
  return rank <= MOOD.calmUpTo ? "calm" : rank > MOOD.wildAbove ? "wild" : "normal";
}

/** Sessions of bars a full mood needs, its own day included. */
export function moodSessions(trendDays: number): number {
  return Math.max(trendDays + MOOD.trendWarmup, MOOD.atrDays + MOOD.lookback + 1);
}

/** The first date to fetch SPY from so `date` gets a full mood (weekends and holidays allowed for). */
export function moodHistoryStart(date: string, trendDays: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - (Math.ceil(moodSessions(trendDays) * 1.5) + 20));
  return d.toISOString().slice(0, 10);
}

/**
 * The trend dial on bar `i`, walked forward from MOOD.trendWarmup sessions earlier (the three-step dial of
 * regime.ts: up or down with a TREND_BUFFER band, caution while the price sits on the wrong side of its
 * average). Its running average starts inside that stretch too, so the arithmetic is the same to the last
 * bit whichever bar the series starts from. Null without that much history.
 */
function trendAt(bars: readonly Bar[], i: number, days: number): Dial3 | null {
  const from = i - MOOD.trendWarmup;
  if (from < days - 1) return null;
  const close = (k: number) => (bars[k] as Bar).close;
  let sum = 0;
  for (let k = from - days + 1; k <= from; k++) sum += close(k);
  let trend: "up" | "down" = close(from) >= sum / days ? "up" : "down";
  for (let k = from + 1; k <= i; k++) {
    sum += close(k) - close(k - days);
    const avg = sum / days;
    if (trend === "up" && close(k) < avg * (1 - TREND_BUFFER)) trend = "down";
    else if (trend === "down" && close(k) > avg * (1 + TREND_BUFFER)) trend = "up";
  }
  const against = trend === "up" ? close(i) < sum / days : close(i) > sum / days;
  return against ? "caution" : trend;
}

/** The mood on every date with a full history, in one pass over the bars (for the lab and back-fill). */
export function moodSeries(bars: readonly Bar[], trendDays: number): Map<string, Mood> {
  const index = new Map(bars.map((b, i) => [b.date, i]));
  const atr = atrPctSeries(bars);
  const out = new Map<string, Mood>();
  for (let i = MOOD.lookback - 1; i < atr.length; i++) {
    const { date, pct } = atr[i] as { date: string; pct: number };
    const trend = trendAt(bars, index.get(date) as number, trendDays);
    if (!trend) continue;
    const from = i - MOOD.lookback + 1;
    const n = MOOD.lookback;
    // Mid-rank: ties count half, so a flat stretch reads as normal rather than as a record.
    let below = 0;
    for (let k = from; k <= i; k++) {
      const v = (atr[k] as { pct: number }).pct;
      below += v < pct ? 1 : v === pct ? 0.5 : 0;
    }
    const rank = below / n;
    const vol = volOf(rank);
    out.set(date, {
      date,
      trend,
      vol,
      label: `${trend}-${vol}`,
      atrPct: Math.round(pct * 1000) / 1000,
      rank: Math.round(rank * 1000) / 1000,
    });
  }
  return out;
}

/**
 * SPY's bars for a live scan's mood: the scan's own when they already reach back to moodHistoryStart, else
 * fetched from there, so the live mood is read over the same stretch as the lab's and the back-fill's. On a
 * data error the scan's own bars are used (a mood without its full history comes out unknown, and the
 * weekly back-fill tags it later); with none, the error is passed on.
 */
export async function moodBars(
  provider: Pick<DailyBarsProvider, "dailyBars">,
  symbol: string,
  day: string,
  trendDays: number,
  now: Date,
  have?: readonly Bar[] | null,
): Promise<Bar[]> {
  const start = moodHistoryStart(day, trendDays);
  if (have?.length && (have[0] as Bar).date <= start) return [...have];
  try {
    return completedBars(await provider.dailyBars(symbol, start), now);
  } catch (error) {
    if (!(error instanceof DataError) || !have) throw error;
    return [...have];
  }
}

const dayGap = (a: string, b: string) =>
  Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);

/**
 * The mood on a signal day, read only from bars on or before it (no lookahead). On a day SPY didn't
 * trade (a crypto weekend), the last session before it. Null without enough history.
 */
export function moodOn(bars: readonly Bar[], date: string, trendDays: number): Mood | null {
  let end = bars.length;
  while (end > 0 && (bars[end - 1] as Bar).date > date) end--;
  if (end === 0) return null;
  const last = bars[end - 1] as Bar;
  if (dayGap(last.date, date) > MOOD.maxGapDays) return null;
  return moodSeries(bars.slice(0, end), trendDays).get(last.date) ?? null;
}

/** The mood for a date from a precomputed series: the last mood on or before it, within the gap limit. */
export function moodAt(
  series: ReadonlyMap<string, Mood>,
  dates: readonly string[],
  date: string,
): Mood | null {
  let lo = 0;
  let hi = dates.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if ((dates[mid] as string) <= date) lo = mid + 1;
    else hi = mid;
  }
  const d = dates[lo - 1];
  if (d === undefined || dayGap(d, date) > MOOD.maxGapDays) return null;
  return series.get(d) ?? null;
}

const TREND_WORDS: Record<Dial3, string> = { up: "uptrend", caution: "caution", down: "downtrend" };

/** "up-calm" as words: "uptrend, calm". */
export function moodWords(label: string): string {
  const [t, v] = label.split("-") as [Dial3, Vol];
  return TREND_WORDS[t] && v ? `${TREND_WORDS[t]}, ${v}` : "unknown";
}

/** One line for the morning message. */
export function moodLine(m: Pick<Mood, "label" | "atrPct">): string {
  return `Market mood: ${moodWords(m.label)} (SPY's 20-day range ${m.atrPct.toFixed(2)}% a day)`;
}

/** The state key the scans keep today's mood under, for the morning message and the debate. */
export const MOOD_TODAY = "mood:today";

/** Today's mood as the last scan read it, or null. */
export function moodToday(ledger: Ledger): Mood | null {
  try {
    return JSON.parse(ledger.getState(MOOD_TODAY) ?? "null") as Mood | null;
  } catch {
    return null;
  }
}

/**
 * Tags every idea that has no mood yet (or an unknown one) from SPY's bars, plus any SPY bars kept in the
 * replay snapshots. Each mood reads only bars up to the idea's signal day. Ideas the bars don't cover stay
 * marked unknown. Returns how many were tagged.
 */
export function backfillMoods(
  ledger: Ledger,
  bars: readonly Bar[] | null,
  trendDays: number,
  symbol = "SPY",
  /** Also read SPY bars kept in replay snapshots (the weekly back-fill; the scans skip it to stay quick). */
  snapshots = true,
): { tagged: number; unknown: number } {
  const todo = ledger.untaggedProposals();
  if (todo.length === 0) return { tagged: 0, unknown: 0 };
  const byDate = new Map<string, Bar>();
  if (snapshots) for (const b of ledger.snapshotBars(symbol)) byDate.set(b.date, b);
  for (const b of bars ?? []) byDate.set(b.date, b);
  const merged = [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));
  const series = moodSeries(merged, trendDays);
  const dates = [...series.keys()];
  let tagged = 0;
  let unknown = 0;
  for (const p of todo) {
    const m = moodAt(series, dates, p.basedOn);
    if (m) {
      ledger.saveMood(p.id, m);
      tagged++;
    } else {
      ledger.saveMood(p.id, null);
      unknown++;
    }
  }
  return { tagged, unknown };
}

/**
 * Hands SPY's bars to the ledger, so every idea recorded this run is tagged with its mood, tags any older
 * idea that has none yet, and keeps today's mood for the morning message and the debate. Returns the mood
 * of `day` (the signal day), or null without enough history.
 */
export function readMood(
  ledger: Ledger,
  spy: readonly Bar[],
  days: number,
  day: string,
  symbol: string,
): Mood | null {
  ledger.setMarketBars(spy, days);
  backfillMoods(ledger, spy, days, symbol, false);
  const mood = ledger.marketMood(day);
  if (mood) ledger.setState(MOOD_TODAY, JSON.stringify(mood));
  return mood;
}
