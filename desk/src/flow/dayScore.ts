import type { Outcome, Proposal } from "../core/types.ts";

/**
 * The end-of-day scorecard: one block at the top of the evening results message. It covers the
 * alerted ideas graded in this review, and the ones you marked as taken. Telegram only.
 */
export interface DayIdea {
  p: Pick<Proposal, "symbol" | "side">;
  worst: Pick<Outcome, "status" | "r">;
  taken: boolean;
}

const filled = (o: DayIdea["worst"]) => !["no_fill", "expired"].includes(o.status);
const r2 = (r: number) => `${r >= 0 ? "+" : ""}${r.toFixed(2)}R`;

function line(label: string, ideas: readonly DayIdea[]): string {
  const live = ideas.filter((i) => filled(i.worst));
  if (live.length === 0) return `${label}: ${ideas.length} ideas, none filled.`;
  const wins = live.filter((i) => i.worst.r > 0).length;
  const total = live.reduce((s, i) => s + i.worst.r, 0);
  return `${label}: ${live.length} filled of ${ideas.length}, ${wins} won (${Math.round((wins / live.length) * 100)}%), total ${r2(total)}.`;
}

/** The scorecard block, or null when nothing alerted was graded. */
export function dayScorecard(ideas: readonly DayIdea[]): string | null {
  if (ideas.length === 0) return null;
  const taken = ideas.filter((i) => i.taken);
  const live = ideas.filter((i) => filled(i.worst)).sort((a, b) => a.worst.r - b.worst.r);
  const lines = ["📊 <b>Scorecard</b>", line("All alerts", ideas)];
  lines.push(taken.length ? line("You took", taken) : "You took: none marked as taken.");
  const best = live.at(-1);
  const worst = live[0];
  if (best && worst && live.length > 1)
    lines.push(`Best ${best.p.symbol} ${r2(best.worst.r)}; worst ${worst.p.symbol} ${r2(worst.worst.r)}.`);
  else if (best) lines.push(`Only fill: ${best.p.symbol} ${r2(best.worst.r)}.`);
  return lines.join("\n");
}
