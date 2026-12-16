import { SCORE, TIERS, type Tier } from "../lab/scoreboard.ts";
import { BOARD } from "../lab/scoreboardCells.ts";
import type { ScoreboardSummary, StrategyState } from "../lab/scoreboardRound.ts";

/**
 * The scoreboard in words: the weekly report's SCOREBOARD block (at most 25 lines) and the phone app's
 * card. Both say plainly that this is a ranking in shadow: no size, alert, veto or ticket changes. Neither
 * says an edge is proven unless a strategy is a champion-candidate in force; today none can be.
 */
export const BOARD_LINES_MAX = 25;

const TIER_WORDS: Record<Tier, string> = {
  "champion-candidate": "champion-candidate",
  promising: "promising",
  unproven: "unproven",
  reject: "reject",
};

const fmtR = (x: number | null) => (x === null ? "n/a" : `${x >= 0 ? "+" : ""}${x.toFixed(2)}R`);
const fmtSize = (x: number) => (Number.isInteger(x) ? x.toFixed(1) : String(x));

/** The scored strategies, most evidence first: raw points, then more trades, then name. */
export function byEvidence(states: readonly StrategyState[]): StrategyState[] {
  return states
    .filter((s) => !s.tooFew && s.scoreRaw !== null)
    .sort((a, b) => (b.scoreRaw ?? 0) - (a.scoreRaw ?? 0) || b.n - a.n || a.name.localeCompare(b.name));
}

/** Strategies per tier in force. */
export function tierCounts(states: readonly StrategyState[]): Record<Tier, number> {
  const out = Object.fromEntries(TIERS.map((t) => [t, 0])) as Record<Tier, number>;
  for (const s of states) if (s.tierInForce) out[s.tierInForce]++;
  return out;
}

const where = (s: StrategyState) => s.classes.join(" + ") || "stocks";

function rankLine(i: number, s: StrategyState): string {
  const tier = s.tierInForce ?? s.tier ?? "unproven";
  const cap =
    s.score !== null && s.scoreRaw !== null && s.score < s.scoreRaw
      ? ` (${s.score.toFixed(0)} after the cap)`
      : "";
  return `  ${i}. ${s.name} (${where(s)}): ${TIER_WORDS[tier]}, evidence ${s.scoreRaw?.toFixed(0)} of 100${cap}, ${fmtR(s.avgR)} a trade over ${s.n}, floor ${fmtR(s.floor)}.`;
}

export function scoreboardLines(summary: ScoreboardSummary): string[] {
  const { states } = summary;
  const ranked = byEvidence(states);
  const counts = tierCounts(states);
  const tooFew = states.filter((s) => s.tooFew).length;
  const lines = ["SCOREBOARD (shadow: ranks and reports only; no size, alert, veto or ticket is changed):"];
  if (states.length === 0) {
    lines.push("- No graded ideas yet, so nothing is scored. Every size stays at base.");
    return lines;
  }
  const champs = states.filter((s) => s.tierInForce === "champion-candidate");
  lines.push(
    `- ${ranked.length} strategies scored, ${tooFew} with under ${BOARD.minCell} graded trades ("too few"); ${summary.cells.scored} cells scored by strategy, asset class and market mood, ${summary.cells.tooFew} too few. Tiers in force: champion-candidate ${counts["champion-candidate"]}, promising ${counts.promising}, unproven ${counts.unproven}, reject ${counts.reject}.`,
  );
  lines.push(
    champs.length
      ? `- Champion-candidate: ${champs.map((s) => s.name).join(", ")}. That is a candidate, not a result: it needs 60+ forward trades over 6+ months with a positive floor, and the league's replay agreeing, before any size above base.`
      : `- No strategy has a proven edge: none is a champion-candidate (it must pass the lock box and the multiple-testing correction). Every size stays at base; the score is capped at ${SCORE.capUnproven} until it does.`,
  );
  const top = ranked.slice(0, 5);
  const bottomFrom = Math.max(top.length, ranked.length - 5);
  if (top.length) {
    lines.push("- Top by evidence:");
    lines.push(...top.map((s, i) => rankLine(i + 1, s)));
  }
  if (bottomFrom < ranked.length) {
    lines.push("- Bottom by evidence (the last line has the least):");
    lines.push(...ranked.slice(bottomFrom).map((s, i) => rankLine(bottomFrom + i + 1, s)));
  }
  // What changed this week, and what is waiting for its monthly date.
  const newly = summary.changes.filter((c) => c.from === null);
  const moved = summary.changes.filter((c) => c.from !== null);
  if (moved.length)
    for (const c of moved.slice(0, 4)) lines.push(`- Changed: ${c.name} ${c.from} to ${c.to} (${c.reason}).`);
  if (newly.length) lines.push(`- Newly scored this week: ${newly.length}.`);
  if (!summary.changes.length) lines.push("- No tier changed this week.");
  const waiting = states.filter((s) => s.pending);
  for (const s of waiting.slice(0, 4))
    lines.push(
      `- Would move ${s.name} from ${s.tierInForce} to ${s.pending?.tier} on ${s.pending?.on} (tiers change at most once per 28 days, one rank up at a time).`,
    );
  if (waiting.length > 4) lines.push(`- ${waiting.length - 4} more tier changes waiting for their dates.`);
  // The allocation rule's would-size values.
  const trims = states.filter((s) => s.size.multiplier < 1);
  const ups = states.filter((s) => s.size.multiplier > 1);
  lines.push(
    trims.length || ups.length
      ? `- Would size (shadow, nothing is applied): ${[...trims, ...ups].map((s) => `${s.name} ${fmtSize(s.size.multiplier)}`).join(", ")}; every other strategy 1.0.`
      : "- Would size (shadow, nothing is applied): every strategy 1.0, base size.",
  );
  if (summary.nextStepDate) lines.push(`- Next day a tier may change: ${summary.nextStepDate}.`);
  const best = ranked.find((s) => s.tierInForce !== "reject");
  if (best?.capReason) lines.push(`- Why the best is capped: ${best.name} ${best.capReason}.`);
  return lines.slice(0, BOARD_LINES_MAX);
}

/** The weekly line when the scoreboard could not run: neutral, and it says why. */
export function scoreboardFailedLines(error: string): string[] {
  return [
    "SCOREBOARD (shadow):",
    `- It could not run this week (${error}). Nothing depends on it: every size stays at base.`,
  ];
}

/** The phone app's card: aggregates only, never a ticker, a live level or a chat id. */
export interface AppScoreboard {
  asOf: string;
  mode: "shadow";
  tiers: { championCandidate: number; promising: number; unproven: number; reject: number };
  strategiesTooFew: number;
  /** True only when a strategy is a champion-candidate in force: never today. */
  barMet: boolean;
  headline: string;
  top: { name: string; assetClass: string; tier: string; score: number; confidence: string; n: number }[];
  losers: string[];
  nextStepDate: string | null;
}

export function appScoreboard(summary: ScoreboardSummary): AppScoreboard {
  const counts = tierCounts(summary.states);
  const barMet = counts["champion-candidate"] > 0;
  const ranked = byEvidence(summary.states);
  const scored = ranked.length;
  return {
    asOf: summary.asOf,
    mode: "shadow",
    tiers: {
      championCandidate: counts["champion-candidate"],
      promising: counts.promising,
      unproven: counts.unproven,
      reject: counts.reject,
    },
    strategiesTooFew: summary.states.filter((s) => s.tooFew).length,
    barMet,
    headline: barMet
      ? "A strategy is a champion-candidate. That is a candidate only, until its forward record clears the gates."
      : scored
        ? "No strategy has proven an edge yet."
        : "Not enough graded trades to score any strategy yet.",
    top: ranked.slice(0, 5).map((s) => ({
      name: s.name,
      assetClass: where(s),
      tier: s.tierInForce ?? s.tier ?? "unproven",
      score: s.score ?? 0,
      confidence: s.confidence ?? "",
      n: s.n,
    })),
    losers: ranked
      .filter((s) => s.tierInForce === "reject")
      .slice(-3)
      .reverse()
      .map((s) => s.name),
    nextStepDate: summary.nextStepDate,
  };
}
