/**
 * The scoreboard's score: how much trustworthy evidence a strategy has, from 0 to 100. Not how much it
 * made. Ten visible parts add up; two hard gates cap the total, so nothing ranks high on a lucky streak:
 *
 * - fails the lock box (the newest, never-tuned-on stretch) or the multiple-testing correction: capped at
 *   CAP.unproven (40) and called "unproven";
 * - too few unseen trades to say anything: capped at CAP.insufficient (20).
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
    lock: 20,
    mcBoot: 8,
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
  /** A month-clustered t of this earns the full walk-forward points. */
  tFull: 3,
  /** Lock-box trades that earn the full lock-box points (fewer: scaled down). */
  lockNFull: 30,
  /** Trades that earn the full sample-size points. */
  nFull: 200,
  /** Total net R over max drawdown R that earns the full drawdown points. */
  calmarFull: 3,
  /** years / (years + 3): stops a 1-of-1 from scoring full. */
  yearShrink: 3,
  /** siblings / (siblings + 3): the same for the cross-test. */
  crossShrink: 3,
  /** Unseen trades needed to count as testable at all, and lock-box trades needed to pass the lock box. */
  minUnseenTrades: { stock: 100, other: 15 },
  minLockTrades: { stock: 30, other: 5 },
  promising: { maxBootstrapP: 0.1, maxRandomShare: 0.1 },
  champion: { minRaw: 60, bonferroni: 0.05, fdr: 0.1 },
} as const;

export type Tier = "champion-candidate" | "promising" | "unproven" | "reject";

/** Best first. */
export const TIERS: readonly Tier[] = ["champion-candidate", "promising", "unproven", "reject"];

export type PartName = keyof typeof SCORE.weights;

export interface ScoreInput {
  /** Unseen trades. */
  n: number;
  /** Their average R after costs. */
  wfAvgR: number | null;
  /** The month-clustered t of that average. */
  tMonth: number | null;
  /** Average R above random entries on the same days, where known (null: not known, no penalty). */
  excessR: number | null;
  /** What one round trip of costs takes, in R a trade. */
  costR: number | null;
  /** Peak-to-trough fall of the running total, in R. */
  maxDDR: number | null;
  lockAvgR: number | null;
  lockN: number;
  lockExcessR: number | null;
  /** Month-block bootstrap p of the average (chance alone gives this much). */
  bootstrapP: number | null;
  /** Share of random-entry runs that did as well. */
  randomShare: number | null;
  /** p corrected for every variant tried (Bonferroni), and the false-discovery q. */
  pBonferroni: number | null;
  qFdr: number | null;
  yearsPositive: number;
  yearsTested: number;
  /** Other buckets with enough trades, and how many of them were positive in both windows. */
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
  failsLock: boolean;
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
  const positive = wf !== null && wf > 0;
  const t = finite(i.tMonth) ? i.tMonth : 0;
  const excessOk = !finite(i.excessR) || i.excessR > 0;
  const lock = finite(i.lockAvgR) ? i.lockAvgR : null;
  const lockx = finite(i.lockExcessR) ? i.lockExcessR : null;
  const p = finite(i.bootstrapP) ? i.bootstrapP : null;
  const rs = finite(i.randomShare) ? i.randomShare : null;
  const pB = finite(i.pBonferroni) ? i.pBonferroni : null;
  const q = finite(i.qFdr) ? i.qFdr : null;
  const dd = finite(i.maxDDR) ? i.maxDDR : null;
  const cost = finite(i.costR) ? i.costR : 0;
  const n = Math.max(0, i.n);

  const parts = {} as Record<PartName, number>;
  parts.wf = positive && excessOk ? W.wf * clip(t / SCORE.tFull) : 0;
  if (lock !== null && lock > 0) {
    let f = clip(i.lockN / SCORE.lockNFull);
    if (lockx !== null && lockx < 0) f *= 0.5;
    parts.lock = W.lock * f;
  } else parts.lock = 0;
  parts.mcBoot = p !== null && positive ? W.mcBoot * clip((0.5 - p) / 0.45) : 0;
  parts.mcRandom = rs !== null && positive ? W.mcRandom * clip((0.5 - rs) / 0.45) : 0;
  parts.mcCorrected = W.mcCorrected * (1 - clip(pB ?? 1));
  parts.years =
    i.yearsTested > 0
      ? W.years * (i.yearsPositive / i.yearsTested) * (i.yearsTested / (i.yearsTested + SCORE.yearShrink))
      : 0;
  parts.cross = W.cross * (i.crossPositive / (i.crossSiblings + SCORE.crossShrink));
  parts.drawdown =
    positive && dd !== null && dd > 0 ? W.drawdown * clip(((wf as number) * n) / dd / SCORE.calmarFull) : 0;
  parts.sample = W.sample * clip(n / SCORE.nFull);
  let avgR2xCosts: number | null = null;
  if (wf !== null) avgR2xCosts = wf - cost;
  parts.cost = positive ? W.cost * clip(((wf as number) - cost) / (wf as number)) : 0;

  const raw = Object.values(parts).reduce((a, b) => a + b, 0);
  const minLock = SCORE.minLockTrades[i.kind];
  const minN = SCORE.minUnseenTrades[i.kind];
  const failsLock = !(lock !== null && lock > 0 && i.lockN >= minLock);
  const failsMultipleTesting = !(
    (pB !== null && pB < SCORE.champion.bonferroni) ||
    (q !== null && q <= SCORE.champion.fdr)
  );
  const insufficient = n < minN;
  let cap: number | null = null;
  let capReason: string | null = null;
  if (insufficient) {
    cap = SCORE.capInsufficient;
    capReason = `too few unseen trades (${n}, needs ${minN})`;
  } else if (failsLock || failsMultipleTesting) {
    cap = SCORE.capUnproven;
    capReason = [
      failsLock ? `fails the lock box (needs a positive average over ${minLock}+ trades)` : null,
      failsMultipleTesting ? "fails the multiple-testing correction" : null,
    ]
      .filter(Boolean)
      .join(" and ");
  }
  const score = cap === null ? raw : Math.min(raw, cap);

  const rawEvidence =
    p !== null &&
    p <= SCORE.promising.maxBootstrapP &&
    rs !== null &&
    rs <= SCORE.promising.maxRandomShare &&
    (lockx === null || lockx >= 0);
  let tier: Tier;
  if (insufficient) tier = "unproven";
  else if (wf !== null && wf <= 0) tier = "reject";
  else if (!failsLock && !failsMultipleTesting && raw >= SCORE.champion.minRaw) tier = "champion-candidate";
  else if (!failsLock && excessOk && rawEvidence && positive) tier = "promising";
  else tier = "unproven";

  const out: ScoreOutput = {
    raw: r1(raw),
    score: r1(score),
    tier,
    parts: Object.fromEntries(Object.entries(parts).map(([k, v]) => [k, r2(v)])) as Record<PartName, number>,
    capReason,
    confidence: "",
    avgR2xCosts,
    failsLock,
    failsMultipleTesting,
    insufficient,
  };
  out.confidence = confidenceOf(i, out);
  return out;
}

/** Plain words for how far to trust a row; the tier says what it is, this says how sure. */
export function confidenceOf(
  i: ScoreInput,
  o: Pick<ScoreOutput, "tier" | "insufficient" | "failsLock">,
): string {
  if (o.tier === "champion-candidate") return "Moderate";
  if (o.insufficient) return "None (too few trades)";
  if (o.tier === "reject") {
    const t = finite(i.tMonth) ? i.tMonth : null;
    return i.n >= 300 || (t !== null && t <= -2) ? "High that it loses" : "Moderate that it loses";
  }
  if (o.tier === "promising") return "Low (hypothesis only)";
  if (o.failsLock) return "Very low (failed the lock box)";
  if ((finite(i.excessR) && i.excessR <= 0) || (finite(i.randomShare) && i.randomShare > 0.1))
    return "Very low (random entries do as well)";
  if (finite(i.bootstrapP) && i.bootstrapP > 0.1) return "Very low (could be luck: bootstrap p above 10%)";
  return "Low";
}
