import type { GradedRow, Ledger, StoredMood } from "../core/db.ts";

/**
 * Champion against challenger, on the SAME days. A challenger's forward record and the champion's are
 * paired day by day: the same stock on the same day where both took it, otherwise the day's average
 * against the day's average. Each pair is one difference (challenger minus champion, in R). Days only one
 * of them traded are left out, so a quiet month for one can't flatter the other.
 *
 * The bar to take over, all forward ideas, none from a backtest:
 * - at least PAIRED.minPairs pairs over at least PAIRED.minMonths months;
 * - the average difference is positive with a t of at least PAIRED.minT, its spread worked out by month
 *   (pairs in the same month move together, so they count as less than independent);
 * - and no market mood with PAIRED.moodMin pairs or more in which the challenger did worse.
 */
export const PAIRED = { minPairs: 30, minT: 2, minMonths: 3, moodMin: 15 } as const;

export interface PairTrade {
  date: string;
  symbol: string;
  r: number;
  mood: string;
}

export interface Pair {
  date: string;
  /** Challenger minus champion, in R. */
  diff: number;
  mood: string;
}

const mean = (xs: readonly number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;

/** The day-by-day pairs. Trades on the same stock pair first; the rest of a day pair as day averages. */
export function pairTrades(chal: readonly PairTrade[], champ: readonly PairTrade[]): Pair[] {
  const byDay = (ts: readonly PairTrade[]) => {
    const m = new Map<string, PairTrade[]>();
    for (const t of ts) m.set(t.date, [...(m.get(t.date) ?? []), t]);
    return m;
  };
  const a = byDay(chal);
  const b = byDay(champ);
  const out: Pair[] = [];
  for (const [date, mine] of [...a].sort(([x], [y]) => x.localeCompare(y))) {
    const theirs = b.get(date);
    if (!theirs) continue;
    const left = [...mine];
    const right = [...theirs];
    for (let i = 0; i < left.length; i++) {
      const t = left[i] as PairTrade;
      const j = right.findIndex((x) => x.symbol === t.symbol);
      if (j < 0) continue;
      out.push({ date, diff: t.r - (right[j] as PairTrade).r, mood: t.mood });
      left.splice(i--, 1);
      right.splice(j, 1);
    }
    if (left.length && right.length)
      out.push({
        date,
        diff: mean(left.map((t) => t.r)) - mean(right.map((t) => t.r)),
        mood: (left[0] as PairTrade).mood,
      });
  }
  return out;
}

/**
 * The mean of `xs` and its t, with the spread clustered by `cluster` (here the month): residuals are summed
 * within each cluster first. Null with fewer than two clusters or no spread.
 */
export function clusteredT(
  xs: readonly { value: number; cluster: string }[],
): { mean: number; t: number | null; clusters: number } | null {
  if (xs.length === 0) return null;
  const m = mean(xs.map((x) => x.value));
  const sums = new Map<string, number>();
  for (const x of xs) sums.set(x.cluster, (sums.get(x.cluster) ?? 0) + (x.value - m));
  const g = sums.size;
  if (g < 2) return { mean: m, t: null, clusters: g };
  const n = xs.length;
  const v = (g / (g - 1)) * ([...sums.values()].reduce((s, e) => s + e * e, 0) / (n * n));
  return { mean: m, t: v > 0 ? m / Math.sqrt(v) : null, clusters: g };
}

export interface PairedVerdict {
  pairs: number;
  months: number;
  /** Average challenger-minus-champion difference a pair, in R. */
  meanDiff: number | null;
  t: number | null;
  /** Moods with PAIRED.moodMin pairs where the challenger did worse, with its difference there. */
  worseIn: { mood: string; pairs: number; meanDiff: number }[];
  ok: boolean;
  /** Why not, in words, when not ok. */
  why: string | null;
}

const fmt = (x: number) => `${x >= 0 ? "+" : ""}${x.toFixed(2)}R`;

export function pairedVerdict(pairs: readonly Pair[]): PairedVerdict {
  const c = clusteredT(pairs.map((p) => ({ value: p.diff, cluster: p.date.slice(0, 7) })));
  const byMood = new Map<string, number[]>();
  for (const p of pairs)
    if (p.mood !== "unknown") byMood.set(p.mood, [...(byMood.get(p.mood) ?? []), p.diff]);
  const worseIn = [...byMood]
    .filter(([, ds]) => ds.length >= PAIRED.moodMin && mean(ds) < 0)
    .map(([mood, ds]) => ({ mood, pairs: ds.length, meanDiff: Math.round(mean(ds) * 100) / 100 }));
  const base = {
    pairs: pairs.length,
    months: c?.clusters ?? 0,
    meanDiff: c ? Math.round(c.mean * 1000) / 1000 : null,
    t: c?.t == null ? null : Math.round(c.t * 100) / 100,
    worseIn,
  };
  const why =
    pairs.length < PAIRED.minPairs
      ? `${pairs.length} of ${PAIRED.minPairs} trades paired on the same days`
      : base.months < PAIRED.minMonths
        ? `pairs in ${base.months} of the ${PAIRED.minMonths} months needed`
        : base.t === null || base.t < PAIRED.minT
          ? `${fmt(base.meanDiff ?? 0)} a trade on the same days, t ${base.t === null ? "n/a" : base.t.toFixed(1)} (needs ${PAIRED.minT})`
          : worseIn.length
            ? `worse in ${worseIn.map((w) => `${w.mood} (${fmt(w.meanDiff)} over ${w.pairs})`).join(", ")}`
            : null;
  return { ...base, ok: why === null, why };
}

/** A recipe's graded, filled forward ideas as pair trades, each with its mood. */
export function pairTradesOf(
  graded: readonly GradedRow[],
  moods: ReadonlyMap<string, StoredMood>,
): PairTrade[] {
  return graded
    .filter((g) => g.worst.fill !== null)
    .map((g) => ({
      date: g.worst.tradeDate,
      symbol: g.proposal.symbol,
      r: g.worst.r,
      mood: moods.get(g.proposal.id)?.label ?? "unknown",
    }));
}

/** The same-days comparison of a challenger against a champion, from the ledger's forward records. */
export function compareOnSameDays(ledger: Ledger, challengerId: string, championId: string): PairedVerdict {
  const moods = ledger.moods();
  return pairedVerdict(
    pairTrades(
      pairTradesOf(ledger.graded({ recipeId: challengerId }), moods),
      pairTradesOf(ledger.graded({ recipeId: championId }), moods),
    ),
  );
}
