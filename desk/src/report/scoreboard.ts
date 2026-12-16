import type { Ledger } from "../core/db.ts";
import type { DeskConfig } from "../core/types.ts";
import { SCORE, TIERS, type Tier } from "../lab/scoreboard.ts";
import { BOARD } from "../lab/scoreboardCells.ts";
import {
  lastScoreboard,
  type ScoreboardSummary,
  type StrategyState,
  scoreboardOn,
} from "../lab/scoreboardRound.ts";

/**
 * The scoreboard in words: the weekly report's SCOREBOARD block (at most 25 lines) and the phone app's
 * card. Both say plainly that this is a ranking in shadow: no size, alert, veto or ticket changes. Neither
 * says an edge is proven unless a strategy is a champion-candidate in force, and even then it says candidate.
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

/**
 * The scored strategies, most evidence first, by the CAPPED score (the raw points before the cap are only
 * shown beside it): then more trades, then name.
 */
export function byEvidence(states: readonly StrategyState[]): StrategyState[] {
  return states
    .filter((s) => !s.tooFew && s.score !== null)
    .sort((a, b) => (b.score ?? 0) - (a.score ?? 0) || b.n - a.n || a.name.localeCompare(b.name));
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
  const raw =
    s.score !== null && s.scoreRaw !== null && s.score < s.scoreRaw
      ? ` (${s.scoreRaw.toFixed(0)} raw, before the cap)`
      : "";
  return `  ${i}. ${s.name} (${where(s)}): ${TIER_WORDS[tier]}, evidence ${s.score?.toFixed(0)} of 100${raw}, ${fmtR(s.avgR)} a trade over ${s.n}, floor ${fmtR(s.floor)}.`;
}

export function scoreboardLines(summary: ScoreboardSummary): string[] {
  const { states } = summary;
  const ranked = byEvidence(states);
  const counts = tierCounts(states);
  const tooFew = states.filter((s) => s.tooFew).length;
  const head = ["SCOREBOARD (shadow: ranks and reports only; no size, alert, veto or ticket is changed):"];
  if (states.length === 0) {
    head.push("- No graded ideas yet, so nothing is scored. Every size stays at base.");
    return head;
  }
  const champs = states.filter((s) => s.tierInForce === "champion-candidate");
  head.push(
    `- ${ranked.length} strategies scored, ${tooFew} with under ${BOARD.minCell} graded trades ("too few"); ${summary.cells.scored} cells scored by strategy, asset class and market mood, ${summary.cells.tooFew} too few. Tiers in force: champion-candidate ${counts["champion-candidate"]}, promising ${counts.promising}, unproven ${counts.unproven}, reject ${counts.reject}.`,
  );
  head.push(
    champs.length
      ? `- Champion-candidate: ${champs.map((s) => s.name).join(", ")}. That is a candidate, not a result: it needs 60+ forward trades over 6+ months with a positive floor, and the league's replay agreeing, before any size above base.`
      : `- No strategy has a proven edge: none is a champion-candidate (it must pass the recent-half check and the multiple-testing correction, over ${SCORE.champion.minTrades}+ trades and ${SCORE.champion.minMonths}+ months). Every size stays at base; the score is capped at ${SCORE.capUnproven} until it does.`,
  );
  // What changed this week, and what is waiting for its date.
  const newly = summary.changes.filter((c) => c.from === null);
  const moved = summary.changes.filter((c) => c.from !== null);
  const changeLines: string[] = [];
  for (const c of moved.slice(0, 4))
    changeLines.push(`- Changed: ${c.name} ${c.from} to ${c.to} (${c.reason}).`);
  if (moved.length > 4) changeLines.push(`- ${moved.length - 4} more tier changes this week.`);
  if (newly.length)
    changeLines.push(`- Newly scored this week (held at unproven for the first 28 days): ${newly.length}.`);
  if (!summary.changes.length) changeLines.push("- No tier changed this week.");
  const waiting = states.filter((s) => s.pending);
  for (const s of waiting.slice(0, 4))
    changeLines.push(
      `- Would move ${s.name} from ${s.tierInForce} to ${s.pending?.tier} on ${s.pending?.on} (a tier moves up at most one rank per 28 days; a fall takes effect at the next weekly review).`,
    );
  if (waiting.length > 4)
    changeLines.push(`- ${waiting.length - 4} more tier changes waiting for their dates.`);
  // The safety lines come last and are never cut: what would be sized, when a tier may move, why the best is capped.
  const trims = states.filter((s) => s.size.multiplier < 1);
  const ups = states.filter((s) => s.size.multiplier > 1);
  const tail = [
    trims.length || ups.length
      ? `- Would size (shadow, nothing is applied): ${[...trims, ...ups].map((s) => `${s.name} ${fmtSize(s.size.multiplier)}`).join(", ")}; every other strategy 1.0.`
      : "- Would size (shadow, nothing is applied): every strategy 1.0, base size.",
  ];
  if (summary.nextStepDate) tail.push(`- Next day a tier may move up: ${summary.nextStepDate}.`);
  const best = ranked.find((s) => s.tierInForce !== "reject");
  if (best?.capReason) tail.push(`- Why the best is capped: ${best.name} ${best.capReason}.`);
  const lists = (k: number): string[] => {
    const top = ranked.slice(0, k);
    const bottomFrom = Math.max(top.length, ranked.length - k);
    const out: string[] = [];
    if (top.length)
      out.push("- Top by evidence (the capped score):", ...top.map((s, i) => rankLine(i + 1, s)));
    if (bottomFrom < ranked.length)
      out.push(
        "- Bottom by evidence (the last line has the least):",
        ...ranked.slice(bottomFrom).map((s, i) => rankLine(bottomFrom + i + 1, s)),
      );
    return out;
  };
  // Shrink the ranking first; the lines above and below it are the ones that must stay.
  let k = 5;
  while (k > 0 && head.length + lists(k).length + changeLines.length + tail.length > BOARD_LINES_MAX) k--;
  const body = [...lists(k), ...changeLines];
  return [...head, ...body.slice(0, Math.max(0, BOARD_LINES_MAX - head.length - tail.length)), ...tail];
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
  /** True only when a strategy is a champion-candidate in force. */
  barMet: boolean;
  headline: string;
  top: { name: string; assetClass: string; tier: string; score: number; confidence: string; n: number }[];
  losers: string[];
  nextStepDate: string | null;
}

/**
 * The scoreboard card as the phone app's feed gets it: what cli.ts `app` puts in the feed. Null when the
 * scoreboard is off or has not run yet.
 */
export function scoreboardFeed(ledger: Ledger, config: Pick<DeskConfig, "scoreboard">): AppScoreboard | null {
  const latest = scoreboardOn(config) ? lastScoreboard(ledger) : null;
  return latest ? appScoreboard(latest) : null;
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
