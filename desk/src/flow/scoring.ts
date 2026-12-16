// The desk's side of the trade score: works out and keeps each idea's pre score when it is alerted,
// adds the post score once it is graded, refits the weights once a month, and writes the review of
// every outlier. The maths is in report/tradeScore.ts. Paper only: nothing here can trade.
import { addDays } from "../core/calendar.ts";
import type { Ledger, ProposalRow } from "../core/db.ts";
import type { Bar, DeskConfig } from "../core/types.ts";
import { insiderLine, loadCatalysts } from "../data/catalysts.ts";
import {
  calibration,
  DEFAULT_WEIGHTS,
  FACTORS,
  type Factors,
  factorsOf,
  fitWeights,
  outliers,
  postScore,
  preScore,
  type Review,
  reviewOf,
  SCORE,
  type ScoreContext,
  type Weights,
} from "../report/tradeScore.ts";
import { allVotes, weightedVotes } from "./debate.ts";
import { adoptedBook, liveWeightBook, type WeightBook, weightsIn } from "./scorecards.ts";

const WEIGHTS_KEY = "score_weights";

interface StoredWeights {
  weights: Weights;
  fittedOn: string;
  trades: number;
}

/** The weights in use: the last monthly fit, or the starting ones. */
export function currentWeights(ledger: Ledger): StoredWeights {
  try {
    const raw = ledger.getState(WEIGHTS_KEY);
    if (raw) {
      const w = JSON.parse(raw) as StoredWeights;
      if (FACTORS.every((k) => typeof w.weights?.[k] === "number")) return w;
    }
  } catch {
    // Fall back to the starting weights.
  }
  return { weights: { ...DEFAULT_WEIGHTS }, fittedOn: "", trades: 0 };
}

function context(
  ledger: Ledger,
  config: DeskConfig,
  spy: readonly Bar[] | null,
  bars?: readonly Bar[] | null,
  backfilled = false,
): ScoreContext {
  return {
    ideas: ledger.proposals(),
    graded: ledger.graded({ alertedOnly: true }),
    verdicts: (id) => ledger.verdicts(id),
    votes: (() => {
      const all = allVotes(ledger);
      // The weights in force, in the mood each idea was made in (flow/scorecards.ts). A pre score worked
      // out after the idea was graded counts every vote once: those weights were learned partly from the
      // idea's own result, and its votes were cast before it.
      let book: WeightBook | null = null;
      return (id: string) => {
        if (!all[id]) return null;
        if (backfilled) return weightedVotes(all[id], {});
        book ??= adoptedBook(ledger) ?? liveWeightBook(ledger, "");
        return weightedVotes(all[id], weightsIn(book, ledger.moodOf(id)?.label));
      };
    })(),
    bars: bars ?? null,
    spy,
    regime: config.regime ? { symbol: config.regime.symbol, days: config.regime.days } : null,
  };
}

/**
 * An idea's pre score: the stored one when it has one, else worked out now and kept. Kept on first
 * use, so the score an alert went out with never changes afterwards.
 */
export function preFor(
  ledger: Ledger,
  config: DeskConfig,
  p: ProposalRow,
  spy: readonly Bar[] | null,
  bars?: readonly Bar[] | null,
  backfilled = false,
): number {
  const stored = ledger.scoreOf(p.id);
  if (stored) return stored.pre;
  const ctx = context(ledger, config, spy, bars ?? ledger.snapshot(p.id)?.bars ?? null, backfilled);
  const { weights } = currentWeights(ledger);
  const f = factorsOf(p, ctx);
  const pre = preScore(f, weights);
  ledger.savePre(p.id, pre, f, weights, backfilled);
  return pre;
}

/**
 * An idea's pre score worked out now but not kept: the stored one when it has one. Used to rank
 * the morning list before the debate, so the votes still count in the score that is kept.
 */
export function previewPre(
  ledger: Ledger,
  config: DeskConfig,
  p: ProposalRow,
  spy: readonly Bar[] | null,
): number {
  const stored = ledger.scoreOf(p.id);
  if (stored) return stored.pre;
  const ctx = context(ledger, config, spy, ledger.snapshot(p.id)?.bars ?? null);
  return preScore(factorsOf(p, ctx), currentWeights(ledger).weights);
}

/** True until the score has enough filled, graded trades behind it to drop the "rough" label. */
export const scoreIsRough = (ledger: Ledger) =>
  filledCount(ledger.graded({ alertedOnly: true })) < SCORE.roughUntil;

/** Graded trades that filled: an idea that never filled risked nothing and tells the score little. */
export const filledCount = (graded: readonly { worst: { fill: number | null } }[]) =>
  graded.filter((g) => g.worst.fill !== null).length;

/** Moves each weight `share` of the way from the old toward the new, then renormalises to sum to 1. */
export function blendWeights(old: Weights, next: Weights, share: number): Weights {
  const mixed = FACTORS.map((k) => (1 - share) * old[k] + share * next[k]);
  const sum = mixed.reduce((a, b) => a + b, 0) || 1;
  const out = {} as Weights;
  FACTORS.forEach((k, i) => {
    out[k] = Math.round(((mixed[i] as number) / sum) * 100) / 100;
  });
  return out;
}

/**
 * Refits the weights when the last fit is SCORE.refitDays old (or there was none) and enough filled trades are
 * graded (SCORE.minFit). Returns the new weights, or null.
 */
export function refitIfDue(ledger: Ledger, today: string): StoredWeights | null {
  const last = currentWeights(ledger);
  if (last.fittedOn && last.fittedOn > addDays(today, -SCORE.refitDays)) return null;
  const graded = new Map(ledger.graded({ alertedOnly: true }).map((g) => [g.proposal.id, g]));
  const samples = ledger
    .scores()
    .filter((s) => graded.get(s.proposalId)?.worst.fill != null)
    .map((s) => ({ f: s.factors as Factors, win: (graded.get(s.proposalId)?.worst.r ?? 0) > 0 }));
  // Fit on the latest SCORE.fitWindow trades, then move only part of the way toward the new fit, so one
  // week's trades can't swing the score: a slow blend, not a weekly reset.
  const recent = samples.slice(-SCORE.fitWindow);
  // Too few filled trades to fit: no refit, so nothing claims the weights were refitted.
  if (recent.length < SCORE.minFit) return null;
  const fitted: StoredWeights = {
    weights: blendWeights(last.weights, fitWeights(recent), SCORE.blend),
    fittedOn: today,
    trades: recent.length,
  };
  ledger.setState(WEIGHTS_KEY, JSON.stringify(fitted));
  return fitted;
}

/** Score samples for the calibration table: each graded trade's pre score and result. */
export function scoreSamples(ledger: Ledger): { id: string; pre: number; post: number | null; r: number }[] {
  const graded = new Map(ledger.graded({ alertedOnly: true }).map((g) => [g.proposal.id, g]));
  return ledger.scores().flatMap((s) => {
    const g = graded.get(s.proposalId);
    if (!g || g.worst.fill === null) return [];
    return [{ id: s.proposalId, pre: s.pre, post: s.post, r: g.worst.r }];
  });
}

/** Catalyst lines for a symbol on a day: insiders and a nearby earnings date, when the file has them. */
function catalystLines(symbol: string, day: string): string[] {
  const c = loadCatalysts(day)?.symbols[symbol];
  const out: string[] = [];
  const insiders = insiderLine(c);
  if (insiders) out.push(insiders);
  if (c?.nextEarnings && c.nextEarnings.date >= addDays(day, -3) && c.nextEarnings.date <= addDays(day, 3))
    out.push(`Earnings around ${c.nextEarnings.date} (${c.nextEarnings.basis}).`);
  return out;
}

/**
 * After grading: backfills any missing pre score, adds post scores, flags outliers and writes a review
 * for each new one. Returns the new reviews. `barsFor` fetches a symbol's daily bars for the review.
 */
export async function scoreGraded(
  ledger: Ledger,
  config: DeskConfig,
  spy: readonly Bar[] | null,
  barsFor: (symbol: string) => Promise<readonly Bar[] | null>,
): Promise<Review[]> {
  const graded = ledger.graded({ alertedOnly: true }).filter((g) => g.worst.fill !== null);
  for (const g of graded) {
    preFor(ledger, config, g.proposal, spy, null, true);
    const post = postScore(g.worst);
    if (post && ledger.scoreOf(g.proposal.id)?.post == null)
      ledger.savePost(g.proposal.id, post.score, post.parts);
  }
  const samples = scoreSamples(ledger).filter((s): s is typeof s & { post: number } => s.post !== null);
  const flagged = outliers(samples);
  const bands = calibration(samples);
  const known = new Set(ledger.reviews().map((r) => r.proposalId));
  const out: Review[] = [];
  for (const g of graded) {
    const kind = flagged.get(g.proposal.id);
    if (!kind || known.has(g.proposal.id)) continue;
    const s = ledger.scoreOf(g.proposal.id);
    if (!s || s.post === null) continue;
    const band = bands.find((b) => {
      const [lo, hi] = b.label.split("-").map(Number) as [number, number];
      return s.pre >= lo && s.pre < (hi === 10 ? 10.01 : hi);
    });
    let bars: readonly Bar[] | null = null;
    try {
      bars = await barsFor(g.proposal.symbol);
    } catch {
      bars = ledger.snapshot(g.proposal.id)?.bars ?? null;
    }
    const review = reviewOf({
      p: g.proposal,
      kind,
      pre: s.pre,
      post: s.post,
      factors: s.factors as Factors,
      outcome: g.worst,
      verdicts: ledger.verdicts(g.proposal.id),
      bars,
      spy,
      catalysts: catalystLines(g.proposal.symbol, g.worst.tradeDate),
      expectedR: band?.avgR ?? null,
    });
    if (ledger.saveReview(g.proposal.id, kind, review)) out.push(review);
  }
  return out;
}

/** How long a review that failed to reach the phone is offered again in the evening message. */
export const REVIEW_RESEND_DAYS = 7;

/**
 * Reviews saved but never sent (the evening message that carried them failed), from the last
 * REVIEW_RESEND_DAYS days, oldest first, leaving out `skip` (this run's new ones).
 */
export function unsentReviews(ledger: Ledger, now: Date, skip: ReadonlySet<string> = new Set()): Review[] {
  const since = new Date(now.getTime() - REVIEW_RESEND_DAYS * 86_400_000).toISOString();
  return ledger
    .reviews()
    .filter((r) => !r.sent && r.createdAt >= since && !skip.has(r.proposalId))
    .map((r) => r.body as Review);
}

/** The short Telegram note for a new review, in Telegram HTML. */
export function reviewNote(r: Review): string {
  const esc = (s: string) =>
    s.replace(/[&<>]/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[ch] ?? ch);
  const head =
    r.kind === "missed"
      ? `🔍 <b>${esc(r.title)}</b>: scored ${r.pre.toFixed(2)} before, ${r.post.toFixed(2)} after`
      : `🌟 <b>${esc(r.title)}</b>: scored ${r.pre.toFixed(2)} before, ${r.post.toFixed(2)} after`;
  const lead = r.kind === "missed" ? r.wrong[0] : r.right[0];
  return [
    head,
    `${r.r >= 0 ? "+" : ""}${r.r.toFixed(2)}R on paper${r.expectedR !== null ? ` (its score band averages ${r.expectedR >= 0 ? "+" : ""}${r.expectedR.toFixed(2)}R)` : ""}`,
    ...(lead ? [`${r.kind === "missed" ? "Called it wrong" : "Called it right"}: ${esc(lead)}`] : []),
    `🧪 For the lab: ${esc(r.suggestion.rule)}`,
  ].join("\n");
}

/** The idea a review is about, for links. */
export const reviewLink = (base: string, proposalId: string) =>
  `${base}/#review/${encodeURIComponent(proposalId)}`;
