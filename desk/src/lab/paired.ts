import type { GradedRow, Ledger, StoredMood } from "../core/db.ts";

/**
 * Champion against challenger, on the SAME days. A challenger's forward record and the champion's are
 * paired day by day: the same stock on the same day where both took it, otherwise the day's average
 * against the day's average. Each pair is one difference (challenger minus champion, in R). Days only one
 * of them traded are left out, so a quiet month for one can't flatter the other.
 *
 * The bar to take over, all forward ideas, none from a backtest:
 * - at least PAIRED.minPairs pairs over at least PAIRED.minMonths months;
 * - the average difference is positive with a t that clears a one-sided test at PAIRED.alpha, its spread
 *   worked out by month (pairs in the same month move together, so they count as less than independent).
 *   With g months the t has g - 1 degrees of freedom, so the bar is Student's t, not the normal 2 (never
 *   under PAIRED.minT), and alpha is split across the challengers tested for the same slot at once;
 * - and no market mood with PAIRED.moodMin pairs or more in which the challenger did worse.
 * The league decides once per upgrade window (lab/league.ts upgradeSide), not every week the line is
 * crossed, so the weekly re-looks don't add up to a lucky promotion.
 */
export const PAIRED = { minPairs: 30, minT: 2, minMonths: 6, alpha: 0.01, moodMin: 15 } as const;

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

/** ln Gamma(z) for z > 0 (Lanczos). */
function lnGamma(z: number): number {
  const c = [
    76.18009172947146, -86.50532032941678, 24.01409824083091, -1.231739572450155, 0.1208650973866179e-2,
    -0.5395239384953e-5,
  ];
  let x = z;
  let y = z;
  let tmp = x + 5.5;
  tmp -= (x + 0.5) * Math.log(tmp);
  let ser = 1 + 1.90015e-10;
  for (const k of c) ser += k / ++y;
  x = Math.log((Math.sqrt(2 * Math.PI) * ser) / z);
  return x - tmp;
}

/** The regularized incomplete beta I_x(a, b), by its continued fraction. */
function betaInc(x: number, a: number, b: number): number {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  const front = Math.exp(lnGamma(a + b) - lnGamma(a) - lnGamma(b) + a * Math.log(x) + b * Math.log(1 - x));
  const cf = (x2: number, a2: number, b2: number) => {
    const tiny = 1e-300;
    let c = 1;
    let d = 1 - ((a2 + b2) * x2) / (a2 + 1);
    d = 1 / (Math.abs(d) < tiny ? tiny : d);
    let h = d;
    for (let m = 1; m <= 300; m++) {
      const m2 = 2 * m;
      for (const aa of [
        (m * (b2 - m) * x2) / ((a2 + m2 - 1) * (a2 + m2)),
        (-(a2 + m) * (a2 + b2 + m) * x2) / ((a2 + m2) * (a2 + m2 + 1)),
      ]) {
        d = 1 + aa * d;
        d = 1 / (Math.abs(d) < tiny ? tiny : d);
        c = 1 + aa / c;
        if (Math.abs(c) < tiny) c = tiny;
        h *= d * c;
      }
      if (Math.abs(d * c - 1) < 1e-12) break;
    }
    return h;
  };
  return x < (a + 1) / (a + b + 2) ? (front * cf(x, a, b)) / a : 1 - (front * cf(1 - x, b, a)) / b;
}

/** P(T >= t) for Student's t with `df` degrees of freedom. */
export function tUpperTail(t: number, df: number): number {
  const tail = 0.5 * betaInc(df / (df + t * t), df / 2, 0.5);
  return t >= 0 ? tail : 1 - tail;
}

/** The t a one-sided test at level `alpha` needs with `df` degrees of freedom (Student's t). */
export function tCritical(alpha: number, df: number): number {
  let lo = 0;
  let hi = 1000;
  for (let i = 0; i < 100; i++) {
    const mid = (lo + hi) / 2;
    if (tUpperTail(mid, df) > alpha) lo = mid;
    else hi = mid;
  }
  return Math.round(((lo + hi) / 2) * 100) / 100;
}

/** The t the same-days test needs with `months` month clusters and `tests` challengers tested at once. */
export function pairedNeedT(months: number, tests = 1): number {
  if (months < 2) return Number.POSITIVE_INFINITY;
  return Math.max(PAIRED.minT, tCritical(PAIRED.alpha / Math.max(1, tests), months - 1));
}

export interface PairedVerdict {
  pairs: number;
  months: number;
  /** Average challenger-minus-champion difference a pair, in R. */
  meanDiff: number | null;
  t: number | null;
  /** The t needed with this many months (Student's t, split across the challengers tested). */
  needT: number;
  /** Enough pairs and months for the t to count at all (the decision really looked). */
  tested: boolean;
  /** Moods with PAIRED.moodMin pairs where the challenger did worse, with its difference there. */
  worseIn: { mood: string; pairs: number; meanDiff: number }[];
  ok: boolean;
  /** Why not, in words, when not ok. */
  why: string | null;
}

const fmt = (x: number) => `${x >= 0 ? "+" : ""}${x.toFixed(2)}R`;

/** The verdict on a challenger's pairs; `tests` is how many challengers were tested for the slot at once. */
export function pairedVerdict(pairs: readonly Pair[], tests = 1): PairedVerdict {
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
  const needT = pairedNeedT(base.months, tests);
  const tested = pairs.length >= PAIRED.minPairs && base.months >= PAIRED.minMonths;
  const why =
    pairs.length < PAIRED.minPairs
      ? `${pairs.length} of ${PAIRED.minPairs} trades paired on the same days`
      : base.months < PAIRED.minMonths
        ? `pairs in ${base.months} of the ${PAIRED.minMonths} months needed`
        : base.t === null || base.t < needT
          ? `${fmt(base.meanDiff ?? 0)} a trade on the same days, t ${base.t === null ? "n/a" : base.t.toFixed(1)} (needs ${needT.toFixed(1)} with ${base.months} months)`
          : worseIn.length
            ? `worse in ${worseIn.map((w) => `${w.mood} (${fmt(w.meanDiff)} over ${w.pairs})`).join(", ")}`
            : null;
  return { ...base, needT, tested, ok: why === null, why };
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

/**
 * The same-days comparison of a challenger against a champion, from the ledger's forward records. `tests`
 * is how many challengers are tested for the champion's slot at once (the test's alpha is split across them).
 */
export function compareOnSameDays(
  ledger: Ledger,
  challengerId: string,
  championId: string,
  tests = 1,
): PairedVerdict {
  const moods = ledger.moods();
  return pairedVerdict(
    pairTrades(
      pairTradesOf(ledger.graded({ recipeId: challengerId }), moods),
      pairTradesOf(ledger.graded({ recipeId: championId }), moods),
    ),
    tests,
  );
}
