import type { Ledger } from "../core/db.ts";
import type { Bar } from "../core/types.ts";
import { type Dial3, threeStepSeries } from "./regime.ts";

/**
 * The market mood each idea was made in: the trend dial (up, caution or down, the three-step dial from
 * regime.ts) crossed with how wild the market is (calm, normal or wild). Wildness is SPY's 20-day ATR as a
 * share of its price, ranked against its own last year: the bottom third is calm, the top third wild.
 *
 * One pure function from bars, so the live scans, the back-fill and the lab all tag the same way. Only bars
 * up to the signal day are read: a mood never knows what came after it.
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
  /** The trailing history the ATR is ranked against: about a year of sessions. */
  lookback: 252,
  /** Fewer ranked days than this and the volatility bucket is unknown. */
  minHistory: 120,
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

/** The ATR of the last `days` true ranges, in percent of the close, on every date with enough bars. */
export function atrPctSeries(
  bars: readonly Bar[],
  days: number = MOOD.atrDays,
): { date: string; pct: number }[] {
  const out: { date: string; pct: number }[] = [];
  const ranges: number[] = [];
  let sum = 0;
  for (let i = 1; i < bars.length; i++) {
    const b = bars[i] as Bar;
    const prev = (bars[i - 1] as Bar).close;
    const tr = Math.max(b.high - b.low, Math.abs(b.high - prev), Math.abs(b.low - prev));
    ranges.push(tr);
    sum += tr;
    if (ranges.length > days) sum -= ranges[ranges.length - 1 - days] as number;
    if (ranges.length >= days && b.close > 0) out.push({ date: b.date, pct: ((sum / days) * 100) / b.close });
  }
  return out;
}

export function volOf(rank: number): Vol {
  return rank <= MOOD.calmUpTo ? "calm" : rank > MOOD.wildAbove ? "wild" : "normal";
}

/** The mood on every date with enough history, in one pass over the bars (for the lab and back-fill). */
export function moodSeries(bars: readonly Bar[], trendDays: number): Map<string, Mood> {
  const dial = threeStepSeries(bars, trendDays);
  const atr = atrPctSeries(bars);
  const out = new Map<string, Mood>();
  for (let i = 0; i < atr.length; i++) {
    const { date, pct } = atr[i] as { date: string; pct: number };
    const trend = dial.get(date);
    if (!trend) continue;
    const from = Math.max(0, i - MOOD.lookback + 1);
    const n = i - from + 1;
    if (n < MOOD.minHistory) continue;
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
