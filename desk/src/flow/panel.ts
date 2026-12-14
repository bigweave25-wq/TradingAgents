import type { GradedRow, ProposalRow } from "../core/db.ts";
import type { Recipe } from "../core/types.ts";

/**
 * The strategy panel. Every recipe is a specialist (one setup, one side, one hold length), and every
 * recipe runs on every scan, champions and challengers alike, so each alert can carry a free vote: how
 * many other specialists flagged the same stock that morning, on which side. Plain code, no AI.
 */

const nameOf = (recipeId: string) => recipeId.split("@")[0] ?? recipeId;

/** The vote line for one alerted idea, from every idea logged for the same session. */
export function panelLine(all: readonly ProposalRow[], p: ProposalRow): string {
  const same = all.filter((x) => x.basedOn === p.basedOn && x.symbol === p.symbol && x.id !== p.id);
  const agree = [...new Set(same.filter((x) => x.side === p.side).map((x) => nameOf(x.recipeId)))];
  const against = [...new Set(same.filter((x) => x.side !== p.side).map((x) => nameOf(x.recipeId)))];
  if (agree.length === 0 && against.length === 0) return "PANEL: no other strategy flagged it.";
  const parts = [
    agree.length
      ? `${agree.length} other ${agree.length === 1 ? "strategy agrees" : "strategies agree"} (${agree.join(", ")})`
      : "no other strategy agrees",
  ];
  if (against.length)
    parts.push(
      `${against.length} ${against.length === 1 ? "sees" : "see"} the other side (${against.join(", ")})`,
    );
  return `PANEL: ${parts.join("; ")}.`;
}

export interface HoldRow {
  holdDays: number;
  recipes: number;
  /** Filled graded ideas across those recipes. */
  trades: number;
  avgR: number | null;
}

/**
 * Forward results by hold length (1 = day trade, 2, 3, 5 sessions): every graded idea of every recipe
 * with that hold, alerted or shadow. This is what tells the desk whether swing holds beat day trades.
 */
export function holdBoard(recipes: readonly Recipe[], graded: readonly GradedRow[]): HoldRow[] {
  const holdOf = new Map(recipes.map((r) => [r.id, r.genes.holdDays ?? 1]));
  const groups = new Map<number, { recipes: Set<string>; rs: number[] }>();
  for (const r of recipes) {
    if (r.status === "retired") continue;
    const h = r.genes.holdDays ?? 1;
    const g = groups.get(h) ?? { recipes: new Set(), rs: [] };
    g.recipes.add(r.id);
    groups.set(h, g);
  }
  for (const row of graded) {
    if (row.worst.fill === null) continue;
    const h = holdOf.get(row.proposal.recipeId);
    if (h === undefined) continue;
    groups.get(h)?.rs.push(row.worst.r);
  }
  return [...groups.entries()]
    .sort(([a], [b]) => a - b)
    .map(([holdDays, g]) => ({
      holdDays,
      recipes: g.recipes.size,
      trades: g.rs.length,
      avgR: g.rs.length ? g.rs.reduce((a, b) => a + b, 0) / g.rs.length : null,
    }));
}

/** The hold board in one message. */
export function holdBoardText(rows: readonly HoldRow[]): string {
  const label = (h: number) => (h === 1 ? "day trades" : `${h}-session holds`);
  const fmt = (r: number | null) =>
    r === null ? "no graded trades yet" : `${r >= 0 ? "+" : ""}${r.toFixed(2)}R a trade`;
  return [
    "HOLD LENGTHS (forward paper results, every strategy with that hold):",
    ...rows.map(
      (r) => `- ${label(r.holdDays)}: ${fmt(r.avgR)} over ${r.trades} trades (${r.recipes} strategies)`,
    ),
  ].join("\n");
}
