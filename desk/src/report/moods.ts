import { ownerOf, SEATS } from "../agents/seats.ts";
import { INTRADAY_SUFFIX, MOONSHOT_NAME } from "../core/buckets.ts";
import type { GradedRow, Ledger, StoredMood } from "../core/db.ts";
import type { Recipe } from "../core/types.ts";
import { type Benchmark, benchmarks } from "../lab/benchmarks.ts";
import { MOOD, MOOD_LABELS, moodToday, moodWords } from "../risk/mood.ts";

/**
 * Results by market mood. Every graded, filled idea counts in the mood it was made in, per strategy and
 * per desk seat: how many, how often it won, its average R (worst case), and, where the yardsticks have
 * one, how it did against a random stock from the same sector over the same days. A cell with fewer than
 * MOOD.minCell trades says "too few": a handful of trades in one mood is noise, not a finding.
 */
export interface MoodCell {
  mood: string;
  n: number;
  winRate: number;
  avgR: number;
  /** Average of the idea's percent move minus its random peer's, where both are known. */
  vsRandomPct: number | null;
  vsRandomN: number;
}

const r2 = (x: number) => Math.round(x * 100) / 100;

/** The cells for one group of graded ideas, in mood order; unknown last. */
export function moodCells(
  graded: readonly GradedRow[],
  moods: ReadonlyMap<string, StoredMood>,
  bench: ReadonlyMap<string, Benchmark> = new Map(),
): MoodCell[] {
  const by = new Map<string, GradedRow[]>();
  for (const g of graded) {
    if (g.worst.fill === null) continue;
    const m = moods.get(g.proposal.id)?.label ?? "unknown";
    by.set(m, [...(by.get(m) ?? []), g]);
  }
  return [...MOOD_LABELS, "unknown"]
    .filter((m) => by.has(m))
    .map((mood) => {
      const rows = by.get(mood) as GradedRow[];
      const rs = rows.map((g) => g.worst.r);
      const vs = rows.flatMap((g) => {
        const b = bench.get(g.proposal.id);
        return b?.peer ? [b.ideaPct - b.peer.pct] : [];
      });
      return {
        mood,
        n: rs.length,
        winRate: r2(rs.filter((r) => r > 0).length / rs.length),
        avgR: r2(rs.reduce((a, b) => a + b, 0) / rs.length),
        vsRandomPct: vs.length ? r2(vs.reduce((a, b) => a + b, 0) / vs.length) : null,
        vsRandomN: vs.length,
      };
    });
}

/** Groups graded ideas by a key (strategy, seat), dropping ideas the key can't place. */
export function groupGraded(
  graded: readonly GradedRow[],
  keyOf: (g: GradedRow) => string | null,
): Map<string, GradedRow[]> {
  const out = new Map<string, GradedRow[]>();
  for (const g of graded) {
    const k = keyOf(g);
    if (k) out.set(k, [...(out.get(k) ?? []), g]);
  }
  return out;
}

const fmtR = (x: number) => `${x >= 0 ? "+" : ""}${x.toFixed(2)}R`;
const fmtPct = (x: number) => `${x >= 0 ? "+" : ""}${x.toFixed(2)}%`;

export function cellText(c: MoodCell): string {
  const vs = c.vsRandomPct === null ? "" : `, ${fmtPct(c.vsRandomPct)} vs a random peer over ${c.vsRandomN}`;
  return `${moodWords(c.mood)}: ${fmtR(c.avgR)} over ${c.n}, won ${Math.round(c.winRate * 100)}%${vs}`;
}

/**
 * Where a group does best and worst, using only moods with enough trades. One line, e.g.
 * "rico-breakout-long: best in uptrend, calm: +0.21R over 22, won 55%; worst in downtrend, wild: ...".
 */
export function bestWorstLine(name: string, cells: readonly MoodCell[], min: number = MOOD.minCell): string {
  const known = cells.filter((c) => c.mood !== "unknown");
  const enough = known.filter((c) => c.n >= min).sort((a, b) => b.avgR - a.avgR);
  if (enough.length === 0) {
    const most = [...known].sort((a, b) => b.n - a.n)[0];
    return `${name}: too few in any one mood (needs ${min}${most ? `; most is ${most.n} in ${moodWords(most.mood)}` : ""}).`;
  }
  const best = enough[0] as MoodCell;
  const worst = enough.at(-1) as MoodCell;
  if (enough.length === 1) return `${name}: only ${cellText(best)} has enough; other moods too few.`;
  return `${name}: best in ${cellText(best)}; worst in ${cellText(worst)}.`;
}

/** The weekly MARKET MOOD block: today's mood, each champion's best and worst mood, and each seat's. */
export function moodReportLines(opts: {
  today: string | null;
  strategies: readonly { name: string; cells: readonly MoodCell[] }[];
  seats: readonly { name: string; cells: readonly MoodCell[] }[];
  unknown: number;
}): string[] {
  const lines = [
    `MARKET MOOD (graded ideas by the mood they were made in; a mood needs ${MOOD.minCell} trades to count):`,
    `- Today: ${opts.today ? moodWords(opts.today) : "unknown"}.`,
    ...opts.strategies.map((s) => `- ${bestWorstLine(s.name, s.cells)}`),
    ...opts.seats.map((s) => `- ${bestWorstLine(s.name, s.cells)}`),
  ];
  if (opts.unknown) lines.push(`- ${opts.unknown} graded ideas have no mood (no SPY bars for their day).`);
  return lines;
}

/**
 * The mood report from the ledger: each champion and each specialist seat (the owner of the strategy an idea
 * came from), with the random-peer comparison where the yardsticks made one.
 */
export function moodReport(
  ledger: Ledger,
  recipes: readonly Recipe[],
): {
  today: string | null;
  strategies: { name: string; cells: MoodCell[] }[];
  seats: { name: string; cells: MoodCell[] }[];
  unknown: number;
} {
  const graded = ledger.graded().filter((g) => g.worst.fill !== null);
  const moods = ledger.moods();
  const bench = new Map(benchmarks(ledger).map((b) => [b.proposalId, b]));
  // A champion's intraday ideas are the same rules spotted during the session: they count as its own.
  const byRecipe = groupGraded(graded, (g) =>
    g.proposal.recipeId.endsWith(INTRADAY_SUFFIX)
      ? g.proposal.recipeId.slice(0, -INTRADAY_SUFFIX.length)
      : g.proposal.recipeId,
  );
  const strategies = recipes
    .filter((r) => r.status === "champion")
    .map((r) => ({ name: r.name, cells: moodCells(byRecipe.get(r.id) ?? [], moods, bench) }));
  const byId = new Map(recipes.map((r) => [r.id, r]));
  const bySeat = groupGraded(graded, (g) => {
    // Intraday, crypto and futures ideas carry their champion's id with a suffix.
    const id = g.proposal.recipeId.split("~")[0] as string;
    if (id.startsWith(`${MOONSHOT_NAME}@`)) return "moonshot";
    const r = byId.get(id);
    return r ? ownerOf(r) : null;
  });
  const seats = [...bySeat].map(([seat, rows]) => ({
    name: SEATS[seat as keyof typeof SEATS].title,
    cells: moodCells(rows, moods, bench),
  }));
  return {
    today: moodToday(ledger)?.label ?? null,
    strategies,
    seats,
    unknown: graded.filter((g) => (moods.get(g.proposal.id)?.label ?? "unknown") === "unknown").length,
  };
}
