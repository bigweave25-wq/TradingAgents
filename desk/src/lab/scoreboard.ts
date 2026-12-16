/**
 * The scoreboard's score: how much trustworthy evidence a strategy has, from 0 to 100. Not how much it
 * made. Ten visible parts add up; two hard gates cap the total, so nothing ranks high on a lucky streak:
 *
 * - fails the recent-half check (the newer half of the record must average above zero over enough trades)
 *   or the multiple-testing correction: capped at SCORE.capUnproven (40) and called "unproven";
 * - too few trades to say anything: capped at SCORE.capInsufficient (20).
 *
 * The record is cut in two by date. The walk-forward part reads the OLDER half only and the recent-half
 * part reads the NEWER half only, so the two do not share a trade. This is a stability check, NOT a
 * held-out lock box: nothing was tuned on the older half, but the desk saw both halves while they
 * happened.
 *
 * Pure and deterministic: one row of numbers in, one score out, no I/O and no ledger. The caller builds the
 * row (lab/scoreboardCells.ts reads the desk's own graded ideas). The weights, caps and cutoffs are frozen:
 * changing one is a code change that waits a month before it can move a tier in a report (flow/cadence.ts),
 * so they can't be tuned to whichever strategy is winning.
 */

export const SCORE = {
  /** Points each part can earn; they add to 100. */
  weights: {
    wf: 20,
    recent: 20,
    mcP: 8,
    mcRandom: 7,
    mcCorrected: 5,
    years: 10,
    cross: 10,
    drawdown: 5,
    sample: 5,
    cost: 10,
  },
  capUnproven: 40,
  capInsufficient: 20,
  /** A month-clustered t of this on the older half earns the full walk-forward points. */
  tFull: 3,
  /** Recent-half trades that earn the full recent-half points (fewer: scaled down). */
  recentNFull: 30,
  /** Trades that earn the full sample-size points. */
  nFull: 200,
  /** Total net R over max drawdown R that earns the full drawdown points. */
  calmarFull: 3,
  /** years / (years + 3): stops a 1-of-1 from scoring full. */
  yearShrink: 3,
  /** siblings / (siblings + 3): the same for the cross-test. */
  crossShrink: 3,
  /** Trades needed to count as testable at all: stock cells are held to the stricter number. */
  minUnseenTrades: { stock: 100, other: 50 },
  /** Trades the newer half needs for the recent-half check to pass. */
  minRecentTrades: { stock: 30, other: 15 },
  /** A tier of reject says the strategy loses: it needs this much record, not a short bad run. */
  reject: { minTrades: 30, minMonths: 3 },
  promising: { maxP: 0.1, maxRandomShare: 0.1 },
  champion: { minRaw: 60, bonferroni: 0.05, fdr: 0.1, minTrades: 60, minMonths: 6 },
} as const;

export type Tier = "champion-candidate" | "promising" | "unproven" | "reject";

/** Best first. */
export const TIERS: readonly Tier[] = ["champion-candidate", "promising", "unproven", "reject"];

export type PartName = keyof typeof SCORE.weights;

export interface ScoreInput {
  /** All the trades in the cell. */
  n: number;
  /** Months with trades. */
  months: number;
  /** The average R after costs of the OLDER half (the walk-forward part reads this half only). */
  wfAvgR: number | null;
  /** The month-clustered t of the older half's average. */
  tMonth: number | null;
  /** The average R of the whole record, for the reject tier and the drawdown part; defaults to wfAvgR. */
  avgR?: number | null;
  /** What one round trip of costs takes, in R a trade. */
  costR: number | null;
  /** Peak-to-trough fall of the running total, in R. */
  maxDDR: number | null;
  /** The NEWER half: average R and number of trades. */
  recentAvgR: number | null;
  recentN: number;
  /** One-sided p that the whole record's average is above zero, month-clustered (Student's t, months - 1). */
  pMonth: number | null;
  /**
   * Share of random-entry resamples that did as well. It covers only the ideas that were alerted and have
   * a random same-sector peer (lab/benchmarks.ts), so it is evidence about that subset, not the cell.
   */
  randomShare: number | null;
  /** p corrected for every variant tried (Bonferroni), and the false-discovery q (strategy cells only). */
  pBonferroni: number | null;
  qFdr: number | null;
  yearsPositive: number;
  yearsTested: number;
  /** Other buckets with enough trades, and how many of them were positive in both halves. */
  crossPositive: number;
  crossSiblings: number;
  kind: "stock" | "other";
}

export interface ScoreOutput {
  /** The points added up, before any cap. */
  raw: number;
  /** After the cap. */
  score: number;
  tier: Tier;
  parts: Record<PartName, number>;
  /** Why the cap applied, or null. */
  capReason: string | null;
  confidence: string;
  /** Average R with one more round trip of costs taken off. */
  avgR2xCosts: number | null;
  failsRecent: boolean;
  failsMultipleTesting: boolean;
  insufficient: boolean;
}

const clip = (x: number, lo = 0, hi = 1) => Math.max(lo, Math.min(hi, x));
const r1 = (x: number) => Math.round(x * 10) / 10;
const r2 = (x: number) => Math.round(x * 100) / 100;
const finite = (x: number | null | undefined): x is number => typeof x === "number" && Number.isFinite(x);

export function scoreRow(i: ScoreInput): ScoreOutput {
  const W = SCORE.weights;
  const wf = finite(i.wfAvgR) ? i.wfAvgR : null;
  const all = finite(i.avgR) ? i.avgR : wf;
  const positive = wf !== null && wf > 0;
  const t = finite(i.tMonth) ? i.tMonth : 0;
  const recent = finite(i.recentAvgR) ? i.recentAvgR : null;
  const p = finite(i.pMonth) ? i.pMonth : null;
  const rs = finite(i.randomShare) ? i.randomShare : null;
  const pB = finite(i.pBonferroni) ? i.pBonferroni : null;
  const q = finite(i.qFdr) ? i.qFdr : null;
  const dd = finite(i.maxDDR) ? i.maxDDR : null;
  const cost = finite(i.costR) ? i.costR : 0;
  const n = Math.max(0, i.n);

  const parts = {} as Record<PartName, number>;
  parts.wf = positive ? W.wf * clip(t / SCORE.tFull) : 0;
  parts.recent = recent !== null && recent > 0 ? W.recent * clip(i.recentN / SCORE.recentNFull) : 0;
  parts.mcP = p !== null && positive ? W.mcP * clip((0.5 - p) / 0.45) : 0;
  parts.mcRandom = rs !== null && positive ? W.mcRandom * clip((0.5 - rs) / 0.45) : 0;
  parts.mcCorrected = W.mcCorrected * (1 - clip(pB ?? 1));
  parts.years =
    i.yearsTested > 0
      ? W.years * (i.yearsPositive / i.yearsTested) * (i.yearsTested / (i.yearsTested + SCORE.yearShrink))
      : 0;
  parts.cross = W.cross * (i.crossPositive / (i.crossSiblings + SCORE.crossShrink));
  parts.drawdown =
    all !== null && all > 0 && dd !== null && dd > 0
      ? W.drawdown * clip((all * n) / dd / SCORE.calmarFull)
      : 0;
  parts.sample = W.sample * clip(n / SCORE.nFull);
  let avgR2xCosts: number | null = null;
  if (wf !== null) avgR2xCosts = wf - cost;
  parts.cost = positive ? W.cost * clip(((wf as number) - cost) / (wf as number)) : 0;

  const raw = Object.values(parts).reduce((a, b) => a + b, 0);
  const minRecent = SCORE.minRecentTrades[i.kind];
  const minN = SCORE.minUnseenTrades[i.kind];
  const failsRecent = !(recent !== null && recent > 0 && i.recentN >= minRecent);
  const failsMultipleTesting = !(
    (pB !== null && pB < SCORE.champion.bonferroni) ||
    (q !== null && q <= SCORE.champion.fdr)
  );
  const insufficient = n < minN;
  let cap: number | null = null;
  let capReason: string | null = null;
  if (insufficient) {
    cap = SCORE.capInsufficient;
    capReason = `too few trades (${n}, needs ${minN})`;
  } else if (failsRecent || failsMultipleTesting) {
    cap = SCORE.capUnproven;
    capReason = [
      failsRecent
        ? `fails the recent-half check (needs a positive average over ${minRecent}+ trades in the newer half)`
        : null,
      failsMultipleTesting ? "fails the multiple-testing correction" : null,
    ]
      .filter(Boolean)
      .join(" and ");
  }
  const score = cap === null ? raw : Math.min(raw, cap);

  const rawEvidence =
    p !== null && p <= SCORE.promising.maxP && rs !== null && rs <= SCORE.promising.maxRandomShare;
  const C = SCORE.champion;
  let tier: Tier;
  if (all !== null && all <= 0 && n >= SCORE.reject.minTrades && i.months >= SCORE.reject.minMonths)
    tier = "reject";
  else if (insufficient) tier = "unproven";
  else if (
    !failsRecent &&
    !failsMultipleTesting &&
    raw >= C.minRaw &&
    n >= C.minTrades &&
    i.months >= C.minMonths
  )
    tier = "champion-candidate";
  else if (!failsRecent && rawEvidence && positive) tier = "promising";
  else tier = "unproven";

  const out: ScoreOutput = {
    raw: r1(raw),
    score: r1(score),
    tier,
    parts: Object.fromEntries(Object.entries(parts).map(([k, v]) => [k, r2(v)])) as Record<PartName, number>,
    capReason,
    confidence: "",
    avgR2xCosts,
    failsRecent,
    failsMultipleTesting,
    insufficient,
  };
  out.confidence = confidenceOf(i, out);
  return out;
}

/**
 * Plain words for how far to trust a row; the tier says what it is, this says how sure. It depends on how
 * much record there is (trades and months), so a short record is never "Moderate".
 */
export function confidenceOf(
  i: ScoreInput,
  o: Pick<ScoreOutput, "tier" | "insufficient" | "failsRecent">,
): string {
  const longRecord = i.n >= 200 && i.months >= 12;
  const midRecord = i.n >= 60 && i.months >= 6;
  if (o.tier === "champion-candidate") return longRecord ? "Moderate" : "Low (a short record)";
  if (o.tier === "reject") {
    const t = finite(i.tMonth) ? i.tMonth : null;
    if ((i.n >= 300 && i.months >= 12) || (midRecord && t !== null && t <= -2)) return "High that it loses";
    return midRecord ? "Moderate that it loses" : "Low (a short record) that it loses";
  }
  if (o.insufficient) return "None (too few trades)";
  if (o.tier === "promising") return "Low (hypothesis only)";
  if (o.failsRecent) return "Very low (failed the recent-half check)";
  if (finite(i.randomShare) && i.randomShare > 0.1) return "Very low (random entries do as well)";
  if (finite(i.pMonth) && i.pMonth > 0.1) return "Very low (could be luck: p above 10%)";
  return "Low";
}
