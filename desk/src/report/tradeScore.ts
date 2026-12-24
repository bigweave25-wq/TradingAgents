// The trade score: a 0-10 number (to two places) for each idea when it is alerted (the pre score),
// built from seven weighted checks, and a second 0-10 number once the trade is graded (the post score).
// The weights start as a sensible guess and are refitted once a month from graded results, so a higher
// score really does win more often; a calibration table shows whether it does. A big gap between the
// two scores flags the trade for a full review of why it missed, or why it worked. Reviews suggest rule
// changes for the lab to test; nothing here changes a rule, and nothing here can trade.
import type { GradedRow, ProposalRow } from "../core/db.ts";
import type { Bar, Outcome, Verdict } from "../core/types.ts";
import { regimeOn } from "../risk/regime.ts";

export const FACTORS = ["setup", "track", "trend", "volume", "reward", "agree", "trust"] as const;
export type Factor = (typeof FACTORS)[number];
export type Factors = Record<Factor, number>;
export type Weights = Record<Factor, number>;

/** Plain names for each check, for the app and the reviews. */
export const FACTOR_NAMES: Record<Factor, string> = {
  setup: "setup strength",
  track: "the strategy's record",
  trend: "the market trend",
  volume: "volume",
  reward: "reward vs risk",
  agree: "the desk's agreement",
  trust: "the agent's record",
};

/** The starting weights, before there are enough graded trades to fit them. They add up to 1. */
export const DEFAULT_WEIGHTS: Weights = {
  setup: 0.25,
  track: 0.2,
  trend: 0.15,
  volume: 0.1,
  reward: 0.1,
  agree: 0.1,
  trust: 0.1,
};

export const SCORE = {
  /** Until this many graded trades, the score is labelled rough. */
  roughUntil: 50,
  /** Graded trades needed before the weights are refitted at all. */
  minFit: 60,
  /** Days between refits: weekly review, monthly upgrades (flow/cadence.ts UPGRADE_DAYS). */
  refitDays: 28,
  /** Each refit fits on the latest this-many graded trades... */
  fitWindow: 250,
  /** ...and moves the weights only this share of the way toward the new fit. */
  blend: 0.25,
  /**
   * Before a refit is used, it is fitted on the older trades of the window only and must rank the
   * newest this-share of them (never fewer than `holdoutMin`) better than the weights in use do.
   */
  holdoutShare: 0.25,
  holdoutMin: 15,
  /** How many graded trades it takes for the fitted weights to count as much as the starting ones. */
  priorWeight: 50,
  /** Graded trades a strategy's or agent's record is shrunk toward even by. */
  shrink: 10,
  /** Score bands for the calibration table. */
  bands: [0, 2, 4, 6, 8, 10.01],
  /** A trade is an outlier when post minus pre is at least this many standard deviations out... */
  outlierSd: 2,
  /** ...and at least this many points, so a quiet run of trades doesn't flag small gaps. */
  outlierMin: 3,
  /** Before there are enough trades for a spread, the gap alone decides, at this size. */
  outlierFixed: 4.5,
  /** Trades needed before the spread is used. */
  outlierSample: 10,
} as const;

/** The furthest a trade went against you. It is graded as a distance, so it reads as a minus. */
const worstPoint = (maeR: number) => (maeR === 0 ? "0.00" : `-${Math.abs(maeR).toFixed(2)}`);
const clamp01 = (x: number) => (Number.isFinite(x) ? Math.max(0, Math.min(1, x)) : 0.5);
const round2 = (x: number) => Math.round(x * 100) / 100;
const sigmoid = (x: number) => 1 / (1 + Math.exp(-x));

/** Everything the checks read, with nothing from after the idea's own day. */
export interface ScoreContext {
  ideas: readonly ProposalRow[];
  graded: readonly GradedRow[];
  verdicts: (proposalId: string) => readonly Verdict[];
  /** The desk debate's take and pass totals for an idea, weighted by each seat's record (flow/debate.ts). */
  votes?: (proposalId: string) => { take: number; pass: number } | null;
  /** The idea's own daily bars up to its day (for volume), when known. */
  bars?: readonly Bar[] | null;
  /** SPY's bars and the trend dial's length, for the trend check. */
  spy?: readonly Bar[] | null;
  regime?: { symbol: string; days: number } | null;
}

/** A record shrunk toward even: the mean R of earlier graded trades, pulled toward 0 when there are few. */
function record(rows: readonly GradedRow[]): number {
  const rs = rows.filter((g) => g.worst.fill !== null).map((g) => g.worst.r);
  const m = rs.reduce((a, b) => a + b, 0) / (rs.length + SCORE.shrink);
  return sigmoid(3 * m);
}

/** The seven checks for one idea, each from 0 (bad) to 1 (good), using only what was known that day. */
export function factorsOf(p: ProposalRow, ctx: ScoreContext): Factors {
  const before = ctx.graded.filter((g) => g.worst.tradeDate <= p.basedOn && g.proposal.id !== p.id);
  // Setup strength: where this idea's own score ranks among ideas logged up to its day.
  const peers = ctx.ideas.filter((q) => q.basedOn <= p.basedOn).map((q) => q.score);
  const below = peers.filter((s) => s < p.score).length;
  const same = peers.filter((s) => s === p.score).length;
  const setup = peers.length < 2 ? 0.5 : (below + same / 2) / peers.length;

  let trend = 0.5;
  if (ctx.spy && ctx.regime) {
    const r = regimeOn(ctx.regime.symbol, ctx.spy, ctx.regime.days, p.basedOn);
    if (r) trend = (p.side === "long") === (r.trend === "up") ? 1 : p.side === "long" ? 0 : 0.2;
  }

  const last = ctx.bars?.filter((b) => b.date <= p.basedOn).at(-1);
  const volume = last && p.avgVolume > 0 ? clamp01((last.volume / p.avgVolume - 0.8) / 1.7) : 0.5;

  const mid = (p.entryLow + p.entryHigh) / 2;
  const risk = Math.abs(mid - p.stop);
  const reward = risk > 0 ? clamp01((Math.abs(p.target1 - mid) / risk - 1) / 2) : 0.5;

  const votes = ctx.verdicts(p.id);
  const yes = votes.filter((v) => v.kind === "approve").length;
  const no = votes.filter((v) => v.kind === "veto").length;
  const debated = ctx.votes?.(p.id) ?? { take: 0, pass: 0 };
  const agree = (yes + debated.take + 1) / (yes + no + debated.take + debated.pass + 2);

  return {
    setup: clamp01(setup),
    track: record(before.filter((g) => g.proposal.recipeId === p.recipeId)),
    trend,
    volume,
    reward,
    agree,
    trust: record(before.filter((g) => g.proposal.agent === p.agent)),
  };
}

/** The pre score: the weighted checks on a 0-10 scale, to two places. */
export function preScore(f: Factors, w: Weights = DEFAULT_WEIGHTS): number {
  const total = FACTORS.reduce((a, k) => a + w[k], 0) || 1;
  return round2((10 * FACTORS.reduce((a, k) => a + w[k] * f[k], 0)) / total);
}

export interface PostParts {
  /** The result itself: -1R scores 0, +2R scores 1. */
  result: number;
  /** How much of the best move was kept: 1 when it exited at its best. */
  capture: number;
  /** How little it went against the plan first: 1 when it never did. */
  calm: number;
  /** The plan was followed: the paper engine always follows it. */
  followed: boolean;
}

/** The post score, after grading: mostly the result, plus how much of the move was kept and how calm it was. */
export function postScore(o: Outcome): { score: number; parts: PostParts } | null {
  if (o.fill === null) return null;
  const result = clamp01((o.r + 1) / 3);
  const mfe = o.mfeR ?? null;
  const mae = o.maeR ?? null;
  const capture = mfe !== null && mfe > 0 ? clamp01(o.r / mfe) : o.r >= 0 ? 1 : 0;
  const calm = mae !== null ? clamp01(1 - Math.abs(mae)) : o.r >= 0 ? 1 : 0;
  const score = round2(10 * (0.6 * result + 0.25 * capture + 0.15 * calm));
  return {
    score,
    parts: { result: round2(result), capture: round2(capture), calm: round2(calm), followed: true },
  };
}

/**
 * Refits the weights from graded trades: a small logistic regression of "won" on the seven checks,
 * keeping only checks that point the right way, then blended with the starting weights by how many
 * trades there are. Too few trades and the starting weights stand.
 */
export function fitWeights(
  samples: readonly { f: Factors; win: boolean }[],
  minFit: number = SCORE.minFit,
): Weights {
  if (samples.length < minFit || samples.length === 0) return { ...DEFAULT_WEIGHTS };
  const beta = Object.fromEntries(FACTORS.map((k) => [k, 0])) as Weights;
  let bias = 0;
  const rate = 0.5;
  const l2 = 0.01;
  for (let step = 0; step < 800; step++) {
    const grad = Object.fromEntries(FACTORS.map((k) => [k, 0])) as Weights;
    let gBias = 0;
    for (const s of samples) {
      // Centre each check on 0.5 so the bias carries the base rate.
      const z = bias + FACTORS.reduce((a, k) => a + beta[k] * (s.f[k] - 0.5), 0);
      const err = sigmoid(z) - (s.win ? 1 : 0);
      gBias += err;
      for (const k of FACTORS) grad[k] += err * (s.f[k] - 0.5);
    }
    bias -= (rate * gBias) / samples.length;
    for (const k of FACTORS) beta[k] -= rate * (grad[k] / samples.length + l2 * beta[k]);
  }
  const positive = FACTORS.map((k) => Math.max(0, beta[k]));
  const sum = positive.reduce((a, b) => a + b, 0);
  const n = samples.length;
  const trust = n / (n + SCORE.priorWeight);
  const out = {} as Weights;
  FACTORS.forEach((k, i) => {
    const fitted = sum > 0 ? (positive[i] as number) / sum : DEFAULT_WEIGHTS[k];
    out[k] = round2((1 - trust) * DEFAULT_WEIGHTS[k] + trust * fitted);
  });
  return out;
}

/**
 * How well a set of weights ranks trades it is shown: the share of (winner, loser) pairs in which the
 * winner scored higher, ties counting half (0.5 is a coin toss, 1 ranks every winner above every loser).
 * Null when the trades hold no winner or no loser, so there is nothing to rank.
 */
export function concordance(samples: readonly { f: Factors; win: boolean }[], w: Weights): number | null {
  const wins = samples.filter((s) => s.win).map((s) => preScore(s.f, w));
  const losses = samples.filter((s) => !s.win).map((s) => preScore(s.f, w));
  if (wins.length === 0 || losses.length === 0) return null;
  let total = 0;
  for (const a of wins) for (const b of losses) total += a > b ? 1 : a === b ? 0.5 : 0;
  return total / (wins.length * losses.length);
}

export interface Band {
  label: string;
  trades: number;
  /** Share that won, 0-1; null with no trades. */
  winRate: number | null;
  avgR: number | null;
}

/** How often each score band actually won. A good score climbs from band to band. */
export function calibration(samples: readonly { pre: number; r: number }[]): Band[] {
  const edges = SCORE.bands;
  const out: Band[] = [];
  for (let i = 0; i + 1 < edges.length; i++) {
    const lo = edges[i] as number;
    const hi = edges[i + 1] as number;
    const inBand = samples.filter((s) => s.pre >= lo && s.pre < hi);
    out.push({
      label: `${lo}-${Math.round(hi)}`,
      trades: inBand.length,
      winRate: inBand.length ? round2(inBand.filter((s) => s.r > 0).length / inBand.length) : null,
      avgR: inBand.length ? round2(inBand.reduce((a, s) => a + s.r, 0) / inBand.length) : null,
    });
  }
  return out;
}

export interface Stats {
  trades: number;
  winRate: number | null;
  meanR: number | null;
  medianR: number | null;
  /** Average win times win rate, less average loss times loss rate: what one trade is worth, in R. */
  expectancy: number | null;
  best: number | null;
  worst: number | null;
  /** Mean R of the last 10 less the 10 before: positive when it is getting better. Null with under 20. */
  trend: number | null;
}

/** Stats for a list of results in R, oldest first. */
export function statsOf(rs: readonly number[]): Stats {
  const n = rs.length;
  if (n === 0)
    return {
      trades: 0,
      winRate: null,
      meanR: null,
      medianR: null,
      expectancy: null,
      best: null,
      worst: null,
      trend: null,
    };
  const sorted = [...rs].sort((a, b) => a - b);
  const mid = Math.floor(n / 2);
  const median =
    n % 2 ? (sorted[mid] as number) : ((sorted[mid - 1] as number) + (sorted[mid] as number)) / 2;
  const wins = rs.filter((r) => r > 0);
  const losses = rs.filter((r) => r <= 0);
  const avgWin = wins.length ? wins.reduce((a, b) => a + b, 0) / wins.length : 0;
  const avgLoss = losses.length ? losses.reduce((a, b) => a + b, 0) / losses.length : 0;
  const mean = (xs: readonly number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
  return {
    trades: n,
    winRate: round2(wins.length / n),
    meanR: round2(mean(rs)),
    medianR: round2(median),
    expectancy: round2((wins.length / n) * avgWin + (losses.length / n) * avgLoss),
    best: round2(sorted.at(-1) as number),
    worst: round2(sorted[0] as number),
    trend: n >= 20 ? round2(mean(rs.slice(-10)) - mean(rs.slice(-20, -10))) : null,
  };
}

export type OutlierKind = "missed" | "beat";

/**
 * Which graded trades were outliers: post minus pre far from the usual gap (two standard deviations,
 * and at least 3 points), or before there are 10 trades, a gap of 4.5 points or more. Both ways:
 * "missed" fell far short of its score, "beat" did far better.
 */
export function outliers(
  rows: readonly { id: string; pre: number; post: number }[],
): Map<string, OutlierKind> {
  const gaps = rows.map((r) => r.post - r.pre);
  const out = new Map<string, OutlierKind>();
  let mean = 0;
  let sd = 0;
  const enough = rows.length >= SCORE.outlierSample;
  if (enough) {
    mean = gaps.reduce((a, b) => a + b, 0) / gaps.length;
    sd = Math.sqrt(gaps.reduce((a, g) => a + (g - mean) ** 2, 0) / (gaps.length - 1));
  }
  rows.forEach((r, i) => {
    const gap = gaps[i] as number;
    const far = enough
      ? Math.abs(gap - mean) >= SCORE.outlierSd * sd && Math.abs(gap) >= SCORE.outlierMin
      : Math.abs(gap) >= SCORE.outlierFixed;
    if (far) out.set(r.id, gap < 0 ? "missed" : "beat");
  });
  return out;
}

export interface ReviewInput {
  p: ProposalRow;
  kind: OutlierKind;
  pre: number;
  post: number;
  factors: Factors;
  outcome: Outcome;
  verdicts: readonly Verdict[];
  /** The stock's daily bars around the trade, when known. */
  bars?: readonly Bar[] | null;
  spy?: readonly Bar[] | null;
  /** Public news and filings lines for the trade's session, e.g. insider buys. */
  catalysts?: readonly string[];
  /** Average R of graded trades in the same score band: what the score expected. */
  expectedR?: number | null;
}

export interface Review {
  proposalId: string;
  kind: OutlierKind;
  title: string;
  date: string;
  pre: number;
  post: number;
  expectedR: number | null;
  r: number;
  /** What happened, in order: the open, the best and worst points, the exit. */
  path: string[];
  /** The market that day. */
  market: string | null;
  /** News and filings around the trade. */
  news: string[];
  /** Checks that called it right, and checks that called it wrong. */
  right: string[];
  wrong: string[];
  /** Desk members whose vote was right or wrong. */
  agents: string[];
  /** The candidate rule change for the lab. Never applied by itself. */
  suggestion: { rule: string; why: string };
}

const pctMove = (a: number, b: number) => `${b >= a ? "+" : ""}${(((b - a) / a) * 100).toFixed(1)}%`;

/** A rule change worth testing, from the checks that called it wrong. */
function suggest(
  kind: OutlierKind,
  input: ReviewInput,
  gapAtr: number | null,
): { rule: string; why: string } {
  const { p, factors } = input;
  if (kind === "missed") {
    if (gapAtr !== null && Math.abs(gapAtr) >= 1)
      return {
        rule: `Skip ${p.recipeId} when the open gaps more than 1 ATR past the entry`,
        why: `${p.symbol} opened ${Math.abs(gapAtr).toFixed(1)} ATR away from the plan, so the levels no longer fit.`,
      };
    if (factors.trend < 0.5)
      return {
        rule: `Skip ${p.side === "long" ? "longs" : "shorts"} from ${p.recipeId} when the trend dial is against them`,
        why: "The market trend was against the trade and it lost.",
      };
    if (factors.volume < 0.4)
      return {
        rule: `Require at least 1.2x normal volume on ${p.recipeId}`,
        why: "The setup came on light volume, and light-volume moves fade more often.",
      };
    if (factors.agree < 0.5)
      return {
        rule: `Weigh vetoes more on ${p.recipeId}`,
        why: "Desk members objected and they were right.",
      };
    return {
      rule: `Lower the weight of ${FACTOR_NAMES[topFactor(factors)]} in the score`,
      why: `It scored high on ${p.symbol} and the trade still failed.`,
    };
  }
  if (factors.track < 0.5)
    return {
      rule: `Give ${p.recipeId} more weight while its recent results hold up`,
      why: "Its record held the score down, yet it worked.",
    };
  if (
    input.outcome.mfeR !== undefined &&
    input.outcome.mfeR !== null &&
    input.outcome.mfeR > input.outcome.r + 1
  )
    return {
      rule: `Test a second target or a trailing stop on ${p.recipeId}`,
      why: `It ran ${input.outcome.mfeR.toFixed(1)}R at best and kept ${input.outcome.r.toFixed(1)}R: holding longer may pay.`,
    };
  return {
    rule: `Raise the weight of ${FACTOR_NAMES[topFactor(factors)]} in the score`,
    why: `It was the strongest check on ${p.symbol}, and the trade did far better than its score.`,
  };
}

const topFactor = (f: Factors): Factor => FACTORS.reduce((a, k) => (f[k] > f[a] ? k : a), FACTORS[0]);

/** The full why-it-missed or why-it-worked review of one outlier trade. Free: no AI, just the record. */
export function reviewOf(input: ReviewInput): Review {
  const { p, kind, outcome: o, factors } = input;
  const day = o.tradeDate;
  const bars = input.bars ?? [];
  const i = bars.findIndex((b) => b.date === day);
  const bar = i >= 0 ? bars[i] : undefined;
  const prev = i > 0 ? bars[i - 1] : undefined;
  const path: string[] = [];
  let gapAtr: number | null = null;
  if (bar && prev) {
    const mid = (p.entryLow + p.entryHigh) / 2;
    gapAtr = p.atr > 0 ? (bar.open - mid) / p.atr : null;
    path.push(
      `Opened at $${bar.open.toFixed(2)}, ${pctMove(prev.close, bar.open)} from the last close${gapAtr !== null && Math.abs(gapAtr) >= 0.5 ? ` (${Math.abs(gapAtr).toFixed(1)} ATR from the entry)` : ""}.`,
    );
    path.push(`Day's range $${bar.low.toFixed(2)}-$${bar.high.toFixed(2)}, closed $${bar.close.toFixed(2)}.`);
  }
  if (o.fill !== null) path.push(`Filled at $${o.fill.toFixed(2)}.`);
  if (o.mfeR !== undefined && o.mfeR !== null && o.maeR !== undefined && o.maeR !== null)
    path.push(`Best point ${o.mfeR >= 0 ? "+" : ""}${o.mfeR.toFixed(2)}R, worst ${worstPoint(o.maeR)}R.`);
  path.push(
    `${o.status === "stop" ? "Stopped out" : o.status.startsWith("target") ? "Hit its target" : "Closed at the time stop"}${o.exit !== null ? ` at $${o.exit.toFixed(2)}` : ""}: ${o.r >= 0 ? "+" : ""}${o.r.toFixed(2)}R.`,
  );

  let market: string | null = null;
  const spy = input.spy ?? [];
  const s = spy.findIndex((b) => b.date === day);
  if (s > 0) {
    const move = pctMove((spy[s - 1] as Bar).close, (spy[s] as Bar).close);
    const stock = bar && prev ? pctMove(prev.close, bar.close) : null;
    market = `SPY ${move} that day${stock ? `; ${p.symbol} ${stock}` : ""}.`;
  }

  const won = o.r > 0;
  const right: string[] = [];
  const wrong: string[] = [];
  for (const k of FACTORS) {
    const v = factors[k];
    if (Math.abs(v - 0.5) < 0.15) continue;
    const said = `${FACTOR_NAMES[k]} (${v > 0.5 ? "for" : "against"}, ${Math.round(v * 100)}/100)`;
    if (v > 0.5 === won) right.push(said);
    else wrong.push(said);
  }
  const agents = input.verdicts
    .filter((v) => v.kind !== "comment")
    .map((v) => {
      const yes = v.kind === "approve";
      return `${v.by} ${yes ? "backed it" : "objected"}: ${yes === won ? "right" : "wrong"}`;
    });

  const verb = kind === "missed" ? "missed" : "worked";
  return {
    proposalId: p.id,
    kind,
    title: `Why ${p.symbol} ${verb}`,
    date: day,
    pre: input.pre,
    post: input.post,
    expectedR: input.expectedR ?? null,
    r: round2(o.r),
    path,
    market,
    news: [...(input.catalysts ?? [])],
    right,
    wrong,
    agents,
    suggestion: suggest(kind, input, gapAtr),
  };
}
