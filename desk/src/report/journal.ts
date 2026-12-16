// The journal: one entry per alerted idea (its pre and post score, result, best and worst points and a
// lesson), the outlier reviews, how well the score predicts (calibration), stats per strategy and per
// desk member, the recent run log and the lessons learned. All of it goes into the phone app's
// app.json, so all of it is public paper data only: no taps, no notes, no real fills.
import type { GradedRow, Ledger } from "../core/db.ts";
import { scoreSamples } from "../flow/scoring.ts";
import { appStatus } from "./app.ts";
import {
  type Band,
  calibration,
  FACTOR_NAMES,
  FACTORS,
  type Review,
  SCORE,
  type Stats,
  statsOf,
} from "./tradeScore.ts";

export interface JournalEntry {
  id: string;
  /** The trade's day once graded, else the session it was for. */
  date: string;
  symbol: string;
  side: "long" | "short";
  agent: string;
  strategy: string;
  pre: number | null;
  post: number | null;
  status: string;
  r: number | null;
  mfeR: number | null;
  maeR: number | null;
  outlier: "missed" | "beat" | null;
  lesson: string;
}

export interface JournalFeed {
  /** True until 50 filled, graded trades: the score is a rough guide until then. */
  rough: boolean;
  weights: { name: string; weight: number }[];
  weightsFittedOn: string | null;
  entries: JournalEntry[];
  reviews: Review[];
  calibration: Band[];
  stats: { strategies: ({ name: string } & Stats)[]; agents: ({ name: string } & Stats)[] };
  runs: { kind: string; at: string; minutes: number | null; note: string }[];
  /** Candidate rule changes from the reviews, waiting for the lab. Never applied by themselves. */
  lessons: { date: string; symbol: string; kind: "missed" | "beat"; rule: string; why: string }[];
}

const round2 = (x: number) => Math.round(x * 100) / 100;

function lessonFor(g: GradedRow | undefined, review: Review | undefined): string {
  if (review) return review.suggestion.why;
  if (!g) return "Not graded yet.";
  const o = g.worst;
  if (o.fill === null) return "Never filled: price didn't come to the entry, so nothing was risked.";
  if (o.status === "stop") return "Stopped out: a small, planned loss.";
  if (o.status.startsWith("target")) return "Target hit: the plan worked.";
  if (o.mfeR != null && o.mfeR >= 1 && o.r < 0.5)
    return "It was well up at one point and gave most of it back by the cutoff.";
  return "Closed at the time stop: the move was smaller than the target assumed.";
}

/** Everything the app's journal, review and stats screens show. */
export function journalFeed(
  ledger: Ledger,
  weights: Record<string, number>,
  fittedOn: string | null,
): JournalFeed {
  const graded = ledger.graded({ alertedOnly: true });
  const byId = new Map(graded.map((g) => [g.proposal.id, g]));
  const scores = new Map(ledger.scores().map((s) => [s.proposalId, s]));
  const reviews = ledger.reviews().map((r) => r.body as Review);
  const reviewById = new Map(reviews.map((r) => [r.proposalId, r]));

  const entries = ledger
    .proposals()
    .filter((p) => p.status === "alerted")
    .map((p): JournalEntry => {
      const g = byId.get(p.id);
      const s = scores.get(p.id);
      const review = reviewById.get(p.id);
      return {
        id: p.id,
        date: g?.worst.tradeDate ?? p.basedOn,
        symbol: p.symbol,
        side: p.side,
        agent: p.agent,
        strategy: p.recipeId,
        pre: s?.pre ?? null,
        post: s?.post ?? null,
        status: appStatus(g?.worst ?? null),
        r: g && g.worst.fill !== null ? round2(g.worst.r) : null,
        mfeR: g?.worst.mfeR ?? null,
        maeR: g?.worst.maeR ?? null,
        outlier: review?.kind ?? null,
        lesson: lessonFor(g, review),
      };
    })
    .sort((a, b) => b.date.localeCompare(a.date) || a.symbol.localeCompare(b.symbol));

  const filled = graded.filter((g) => g.worst.fill !== null);
  const group = (key: (g: GradedRow) => string) => {
    const m = new Map<string, number[]>();
    for (const g of filled) m.set(key(g), [...(m.get(key(g)) ?? []), g.worst.r]);
    return [...m]
      .map(([name, rs]) => ({ name, ...statsOf(rs) }))
      .sort((a, b) => (b.expectancy ?? -99) - (a.expectancy ?? -99));
  };

  const runs = ledger.recentRuns(30).map((r) => ({
    kind: r.kind,
    at: r.startedAt,
    minutes: r.finishedAt ? round2((Date.parse(r.finishedAt) - Date.parse(r.startedAt)) / 60000) : null,
    note: r.note.slice(0, 120),
  }));

  return {
    rough: filled.length < SCORE.roughUntil,
    weights: FACTORS.map((k) => ({ name: FACTOR_NAMES[k], weight: weights[k] ?? 0 })),
    weightsFittedOn: fittedOn || null,
    entries,
    reviews: [...reviews].reverse(),
    calibration: calibration(scoreSamples(ledger)),
    stats: { strategies: group((g) => g.proposal.recipeId), agents: group((g) => g.proposal.agent) },
    runs,
    lessons: [...reviews].reverse().map((r) => ({
      date: r.date,
      symbol: r.title.split(" ")[1] ?? "",
      kind: r.kind,
      rule: r.suggestion.rule,
      why: r.suggestion.why,
    })),
  };
}
