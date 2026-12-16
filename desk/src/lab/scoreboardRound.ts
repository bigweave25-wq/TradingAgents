import { MOONSHOT_NAME } from "../core/buckets.ts";
import type { Ledger, ScoreboardRow } from "../core/db.ts";
import type { DeskConfig, Recipe } from "../core/types.ts";
import { nextAfter } from "../flow/cadence.ts";
import { lastLeagueTable } from "./league.ts";
import { TIERS, type Tier } from "./scoreboard.ts";
import { type Cell, ledgerCells } from "./scoreboardCells.ts";
import { loserGap, type SizeOutput, wouldSize } from "./scoreboardSize.ts";

/**
 * The scoreboard's weekly round, in shadow. It reads the desk's own forward record (lab/scoreboardCells.ts)
 * and the league's own hold-out replay, scores every strategy x asset class x market mood cell, and writes:
 *
 * - the `scoreboard` table (every cell, every week it ran);
 * - each strategy's tier in force. A strategy's first scoring is held at "unproven" whatever the evidence
 *   says, and a tier then moves UP at most one rank per UPGRADE_DAYS (flow/cadence.ts, one key per
 *   strategy, `scoreboard:upgrade:<strategy>`). A tier moves DOWN at the next weekly review: a move that
 *   reduces risk is never delayed, and it restarts the wait for the next move up. The fresh tier is shown
 *   beside it every week, with the date a move up could take effect;
 * - the size the allocation rule would give each strategy (lab/scoreboardSize.ts), with the first date its
 *   loser rule was met kept under `scoreboard:losers`;
 * - `scoreboard:latest`, the summary the weekly report and the phone app read.
 *
 * Weekly looks add to the multiple-testing count (the number of days the table has been saved), and the
 * first-scoring hold plus the 28-day wait mean a tier cannot rise on one lucky week.
 *
 * It writes only those keys and that table, all in one transaction: the rows, the tiers and the pacing
 * dates are saved together. Nothing it writes is read by the Risk Desk, the alerts, the tickets or the
 * grading: shadow mode. A rerun on the same day gives the same tiers and reports the same changes. It
 * fails neutral: an error here is caught by the caller and the report says sizes stay at base.
 */

export const BOARD_STATE = {
  tiers: "scoreboard:tiers",
  changes: "scoreboard:changes",
  latest: "scoreboard:latest",
  /** The first day each strategy's loser rule was met, while it stays met. */
  losers: "scoreboard:losers",
} as const;

/** Where a strategy's last tier change is kept for the 28-day pacing. */
export const paceKey = (strategy: string) => `scoreboard:upgrade:${strategy}`;
/** The key the pacing date used before it moved under the scoreboard: prefix; read once, then moved. */
const oldPaceKey = (strategy: string) => `upgrade:scoreboard:${strategy}`;

/** The most tier changes kept in the ledger. */
const KEEP_CHANGES = 200;

export const scoreboardOn = (config: Pick<DeskConfig, "scoreboard">) => config.scoreboard?.enabled === true;

export interface ScoreboardChange {
  at: string;
  strategy: string;
  name: string;
  from: Tier | null;
  to: Tier;
  reason: string;
}

export interface TierInForce {
  tier: Tier;
  since: string;
}

export interface StrategyState {
  strategy: string;
  name: string;
  /** Asset classes the strategy has graded ideas in. */
  classes: string[];
  /** Under the minimum number of graded trades: no score. */
  tooFew: boolean;
  /** This week's tier from the evidence, before the pacing. */
  tier: Tier | null;
  tierInForce: Tier | null;
  tierSince: string | null;
  /** The next rank up the evidence points to, and the first day it may take effect. */
  pending: { tier: Tier; on: string } | null;
  score: number | null;
  scoreRaw: number | null;
  confidence: string | null;
  capReason: string | null;
  n: number;
  avgR: number | null;
  floor: number | null;
  cumR: number;
  /** Ideas with a random same-sector peer: the (alerted-only) population of the random-entry share. */
  randomN?: number;
  /** The league's own hold-out replay of this strategy (lab/league.ts), where it ran one. */
  replay: { trades: number; avgR: number | null; dsr: number | null } | null;
  size: SizeOutput;
}

export interface ScoreboardSummary {
  asOf: string;
  mode: "shadow";
  states: StrategyState[];
  /** The tier changes that took effect today (a rerun on the same day lists the same ones). */
  changes: ScoreboardChange[];
  cells: { scored: number; tooFew: number };
  /** The first day a tier waiting to move up could do so, or null when none is waiting. */
  nextStepDate: string | null;
}

const rankOf = (t: Tier) => TIERS.indexOf(t);

function readJson<T>(ledger: Ledger, key: string, fallback: T): T {
  const raw = ledger.getState(key);
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export const tiersInForce = (ledger: Ledger) =>
  readJson<Record<string, TierInForce>>(ledger, BOARD_STATE.tiers, {});
export const scoreboardChanges = (ledger: Ledger) =>
  readJson<ScoreboardChange[]>(ledger, BOARD_STATE.changes, []);
export const lastScoreboard = (ledger: Ledger) =>
  readJson<ScoreboardSummary | null>(ledger, BOARD_STATE.latest, null);

/** A strategy's name for reports: its recipe's name, else the id itself (quant@v1, moonshot). */
function nameOf(strategy: string, recipes: readonly Recipe[]): string {
  if (strategy === MOONSHOT_NAME) return strategy;
  return recipes.find((r) => r.id === strategy)?.name ?? strategy;
}

export function runScoreboard(opts: {
  ledger: Ledger;
  recipes: readonly Recipe[];
  config: DeskConfig;
  today: string;
  now?: Date;
}): ScoreboardSummary {
  const { ledger, recipes, config, today } = opts;
  const at = (opts.now ?? new Date()).toISOString();
  // Today's look counts, however many times today's run is repeated.
  const cells = ledgerCells(ledger, config, ledger.scoreboardLooksBefore(today) + 1);
  const inForce = tiersInForce(ledger);
  const losers = readJson<Record<string, string>>(ledger, BOARD_STATE.losers, {});
  const previous = lastScoreboard(ledger);
  const replayByRecipe = new Map(
    (lastLeagueTable(ledger)?.rows ?? []).map((r) => [
      r.recipeId,
      { trades: r.holdout.trades, avgR: r.holdout.avgR, dsr: r.holdout.dsr ?? null },
    ]),
  );
  const halted = ledger.getState("halted") === "on";
  const changes: ScoreboardChange[] = [];
  const states: StrategyState[] = [];
  const rows: ScoreboardRow[] = [];
  // Pacing dates are read from the ledger (or the old key) and written with the tiers, never before them.
  const paced = new Map<string, string>();
  const staleKeys: string[] = [];
  const lastChange = (strategy: string): string | null =>
    paced.get(strategy) ?? ledger.getState(paceKey(strategy)) ?? ledger.getState(oldPaceKey(strategy));

  for (const total of cells.filter((c) => c.level === "strategy")) {
    const strategy = total.strategy;
    const name = nameOf(strategy, recipes);
    const mine = cells.filter((c) => c.strategy === strategy);
    const fresh = total.score?.tier ?? null;
    let held = inForce[strategy] ?? null;
    let pending: StrategyState["pending"] = null;
    const old = ledger.getState(oldPaceKey(strategy));
    if (old !== null) {
      // The pacing date moved under the scoreboard's own prefix: carry it over once.
      if (ledger.getState(paceKey(strategy)) === null) paced.set(strategy, old);
      staleKeys.push(oldPaceKey(strategy));
    }
    const record = `${total.stats.n} graded trades, ${total.score?.capReason ?? "no cap"}`;
    if (fresh !== null) {
      if (held === null) {
        // First scoring: held at unproven whatever the evidence says, and its wait starts.
        held = { tier: "unproven", since: today };
        inForce[strategy] = held;
        paced.set(strategy, today);
        changes.push({
          at,
          strategy,
          name,
          from: null,
          to: "unproven",
          reason: `first scored with ${total.stats.n} graded trades; a new strategy starts at unproven, the evidence says ${fresh}`,
        });
      } else if (rankOf(fresh) > rankOf(held.tier)) {
        // A fall takes effect at this weekly review and restarts the wait for any move up.
        changes.push({
          at,
          strategy,
          name,
          from: held.tier,
          to: fresh,
          reason: `${record}; the evidence says ${fresh}`,
        });
        held = { tier: fresh, since: today };
        inForce[strategy] = held;
        paced.set(strategy, today);
      } else if (rankOf(fresh) < rankOf(held.tier) && nextAfter(lastChange(strategy), today) <= today) {
        // Up one rank, and only once per UPGRADE_DAYS.
        const target = TIERS[rankOf(held.tier) - 1] as Tier;
        changes.push({
          at,
          strategy,
          name,
          from: held.tier,
          to: target,
          reason: `${record}; the evidence says ${fresh}`,
        });
        held = { tier: target, since: today };
        inForce[strategy] = held;
        paced.set(strategy, today);
      }
      if (held.tier !== fresh)
        pending = {
          tier: TIERS[rankOf(held.tier) - 1] as Tier,
          on: nextAfter(lastChange(strategy), today),
        };
    }
    const replay = replayByRecipe.get(strategy) ?? null;
    // The day the loser rule was first met, kept while it stays met: the second step waits 28 days from it.
    if (held?.tier === "reject" && loserGap(total.stats) === null) losers[strategy] ??= today;
    else delete losers[strategy];
    const size = wouldSize({
      tier: held?.tier ?? null,
      freshTier: fresh,
      loserSince: losers[strategy] ?? null,
      today,
      forward: total.stats,
      dsr: total.dsr,
      replay: replay ? { trades: replay.trades, avgR: replay.avgR } : null,
      halted,
    });
    states.push({
      strategy,
      name,
      classes: [...new Set(mine.filter((c) => c.level === "class").map((c) => c.assetClass))],
      tooFew: total.tooFew,
      tier: fresh,
      tierInForce: held?.tier ?? null,
      tierSince: held?.since ?? null,
      pending,
      score: total.score?.score ?? null,
      scoreRaw: total.score?.raw ?? null,
      confidence: total.score?.confidence ?? null,
      capReason: total.score?.capReason ?? null,
      n: total.stats.n,
      avgR: total.stats.avgR,
      floor: total.stats.floor,
      cumR: total.stats.cumR,
      randomN: total.stats.randomN,
      replay,
      size,
    });
    for (const c of mine) rows.push(toRow(c, name, today, c === total ? { held, size } : null));
  }

  const scored = cells.filter((c) => !c.tooFew).length;
  const dates = states.filter((s) => s.pending).map((s) => (s.pending as { on: string }).on);
  // A rerun on the same day reports the changes the first run made, plus any new one.
  const carried = previous?.asOf === today ? previous.changes : [];
  const summary: ScoreboardSummary = {
    asOf: today,
    mode: "shadow",
    states,
    changes: [...carried, ...changes],
    cells: { scored, tooFew: cells.length - scored },
    nextStepDate: dates.length ? ([...dates].sort()[0] as string) : null,
  };
  const writes: Record<string, string> = {
    [BOARD_STATE.tiers]: JSON.stringify(inForce),
    [BOARD_STATE.losers]: JSON.stringify(losers),
    [BOARD_STATE.latest]: JSON.stringify(summary),
  };
  if (changes.length)
    writes[BOARD_STATE.changes] = JSON.stringify(
      [...scoreboardChanges(ledger), ...changes].slice(-KEEP_CHANGES),
    );
  for (const [strategy, day] of paced) writes[paceKey(strategy)] = day;
  ledger.saveScoreboard(today, rows, writes, staleKeys);
  return summary;
}

function toRow(
  c: Cell,
  name: string,
  asOf: string,
  roll: { held: TierInForce | null; size: SizeOutput } | null,
): ScoreboardRow {
  const s = c.stats;
  return {
    asOf,
    strategy: c.strategy,
    assetClass: c.assetClass,
    mood: c.mood,
    name,
    n: s.n,
    avgR: c.tooFew ? null : s.avgR,
    winRate: c.tooFew ? null : s.winRate,
    floor: c.tooFew ? null : s.floor,
    t: c.tooFew ? null : s.t,
    cumR: s.cumR,
    tooFew: c.tooFew,
    score: c.score?.score ?? null,
    scoreRaw: c.score?.raw ?? null,
    tier: c.score?.tier ?? "too few",
    tierInForce: roll?.held?.tier ?? null,
    confidence: c.score?.confidence ?? "None (too few trades)",
    parts: c.score?.parts ?? null,
    wouldSize: roll ? roll.size.multiplier : null,
    sizeReason: roll ? roll.size.reason : null,
  };
}

/**
 * The weekly step with its guard: an error never reaches the weekly job. Off, or on and failed, the answer
 * is no summary and a line saying every size stays at base.
 */
export function safeScoreboard(opts: Parameters<typeof runScoreboard>[0]): {
  summary: ScoreboardSummary | null;
  error: string | null;
} {
  if (!scoreboardOn(opts.config)) return { summary: null, error: null };
  try {
    return { summary: runScoreboard(opts), error: null };
  } catch (error) {
    return { summary: null, error: (error as Error).message };
  }
}
