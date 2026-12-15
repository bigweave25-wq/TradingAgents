import type { Bar, Genes, Proposal, Recipe } from "../core/types.ts";

/** What a setup returns: a proposal before the desk gives it ids. */
export type Idea = Omit<Proposal, "id" | "runId">;

/**
 * A setup reads the finished bars up to and including the last one and returns a plan for the next
 * session, or null. It sees nothing after the last bar, so replays cannot peek at the future.
 */
export type Setup = (symbol: string, bars: readonly Bar[], recipe: Recipe) => Idea | null;

const round = (x: number) => Math.round(x * 100) / 100;

/**
 * Entry range, stop and targets. Risk is measured from the far end of the entry range (the worst fill
 * the alert allows), so the targets keep their reward-to-risk anywhere in the range.
 */
export function levels(
  symbol: string,
  recipe: Recipe,
  last: Bar,
  range: number,
  avgVolume: number,
  score: number,
  text: { why: string },
): Idea {
  const g: Genes = recipe.genes;
  const dir = g.side === "long" ? 1 : -1;
  const open = g.anchor === "open";
  const pullback = g.anchor === "pullback";
  // Open-anchored: drawn from the close, standing in for the open; grading shifts them to the real open.
  // Pullback: one limit price, a set number of ATRs back from the close.
  const start = open
    ? round(last.close)
    : pullback
      ? round(last.close - dir * (g.params?.pullbackAtr ?? 0.5) * range)
      : round((g.side === "long" ? last.high : last.low) + dir * g.entryBufferAtr * range);
  const far = open || pullback ? start : round(start + dir * g.entryRangeAtr * range);
  const stop = round(start - dir * g.stopAtr * range);
  const risk = Math.abs(far - stop);
  return {
    recipeId: recipe.id,
    agent: recipe.agent,
    symbol,
    side: g.side,
    basedOn: last.date,
    entryLow: Math.min(start, far),
    entryHigh: Math.max(start, far),
    stop,
    target1: round(far + dir * g.target1R * risk),
    target2: round(far + dir * g.target2R * risk),
    atr: round(range),
    lastClose: last.close,
    avgVolume: Math.round(avgVolume),
    score: Math.round(score * 100) / 100,
    why: open
      ? `${text.why}; enter at the open, stop ${g.stopAtr} ATR, target ${g.target1R * g.stopAtr} ATR`
      : text.why,
    ...(open ? { anchor: "open" as const } : pullback ? { anchor: "pullback" as const } : {}),
    ...(g.exit === "time" || g.exit === "trail" ? { exit: g.exit } : {}),
    ...(g.breakEvenR ? { breakEvenR: g.breakEvenR } : {}),
    ...(g.gapHalf ? { gapHalf: true as const } : {}),
  };
}
