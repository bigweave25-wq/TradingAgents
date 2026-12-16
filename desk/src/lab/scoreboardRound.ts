import { MOONSHOT_NAME } from "../core/buckets.ts";
import type { Ledger, ScoreboardRow } from "../core/db.ts";
import type { DeskConfig, Recipe } from "../core/types.ts";
import { markUpgrade, nextUpgrade, upgradeDue } from "../flow/cadence.ts";
import { lastLeagueTable } from "./league.ts";
import { TIERS, type Tier } from "./scoreboard.ts";
import { type Cell, ledgerCells } from "./scoreboardCells.ts";
import { type SizeOutput, wouldSize } from "./scoreboardSize.ts";

/**
 * The scoreboard's weekly round, in shadow. It reads the desk's own forward record (lab/scoreboardCells.ts)
 * and the league's own hold-out replay, scores every strategy x asset class x market mood cell, and writes:
 *
 * - the `scoreboard` table (every cell, every week it ran);
 * - each strategy's tier in force, which changes at most once per UPGRADE_DAYS (flow/cadence.ts, one key
 *   per strategy) and moves up at most one rank a month; the fresh tier is shown beside it every week,
 *   with the date a change could take effect;
 * - the size the allocation rule would give each strategy (lab/scoreboardSize.ts);
 * - `scoreboard:latest`, the summary the weekly report and the phone app read.
 *
 * It writes only those keys and that table. Nothing it writes is read by the Risk Desk, the alerts, the
 * tickets or the grading: shadow mode. It fails neutral: an error here is caught by the caller and the
 * report says sizes stay at base.
 */

export const BOARD_STATE = {
  tiers: "scoreboard:tiers",
  changes: "scoreboard:changes",
  latest: "scoreboard:latest",
} as const;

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
  /** This week's tier from the evidence, before the monthly pacing. */
  tier: Tier | null;
  tierInForce: Tier | null;
  tierSince: string | null;
  /** The tier the evidence points to now, when it differs, and the first day it may take effect. */
  pending: { tier: Tier; on: string } | null;
  score: number | null;
  scoreRaw: number | null;
  confidence: string | null;
  capReason: string | null;
  n: number;
  avgR: number | null;
  floor: number | null;
  cumR: number;
  /** The league's own hold-out replay of this strategy (lab/league.ts), where it ran one. */
  replay: { trades: number; avgR: number | null; dsr: number | null } | null;
  size: SizeOutput;
}

export interface ScoreboardSummary {
  asOf: string;
  mode: "shadow";
  states: StrategyState[];
  /** The tier changes that took effect this run. */
  changes: ScoreboardChange[];
  cells: { scored: number; tooFew: number };
  /** The first day a tier could change for any strategy. */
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

/** The pacing key for one strategy's tier (flow/cadence.ts keeps its last change under it). */
const cadenceKey = (strategy: string) => `scoreboard:${strategy}`;

export function runScoreboard(opts: {
  ledger: Ledger;
  recipes: readonly Recipe[];
  config: DeskConfig;
  today: string;
  now?: Date;
}): ScoreboardSummary {
  const { ledger, recipes, config, today } = opts;
  const at = (opts.now ?? new Date()).toISOString();
  const cells = ledgerCells(ledger, config);
  const inForce = tiersInForce(ledger);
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

  for (const total of cells.filter((c) => c.level === "strategy")) {
    const strategy = total.strategy;
    const name = nameOf(strategy, recipes);
    const mine = cells.filter((c) => c.strategy === strategy);
    const fresh = total.score?.tier ?? null;
    let held = inForce[strategy] ?? null;
    let pending: StrategyState["pending"] = null;
    if (fresh !== null) {
      if (held === null) {
        // First month with enough trades: the tier takes effect, and its monthly wait starts.
        held = { tier: fresh, since: today };
        inForce[strategy] = held;
        markUpgrade(ledger, cadenceKey(strategy), today);
        changes.push({
          at,
          strategy,
          name,
          from: null,
          to: fresh,
          reason: `first scored with ${total.stats.n} graded trades`,
        });
      } else if (held.tier !== fresh) {
        // Up one rank a month; down as far as the evidence says, at the monthly date.
        const target: Tier =
          rankOf(fresh) < rankOf(held.tier) ? (TIERS[rankOf(held.tier) - 1] as Tier) : fresh;
        if (upgradeDue(ledger, cadenceKey(strategy), today)) {
          changes.push({
            at,
            strategy,
            name,
            from: held.tier,
            to: target,
            reason: `${total.stats.n} graded trades, ${total.score?.capReason ?? "no cap"}; the evidence says ${fresh}`,
          });
          held = { tier: target, since: today };
          inForce[strategy] = held;
          markUpgrade(ledger, cadenceKey(strategy), today);
          if (target !== fresh)
            pending = { tier: fresh, on: nextUpgrade(ledger, cadenceKey(strategy), today) };
        } else pending = { tier: target, on: nextUpgrade(ledger, cadenceKey(strategy), today) };
      }
    }
    const replay = replayByRecipe.get(strategy) ?? null;
    const size = wouldSize({
      tier: held?.tier ?? null,
      tierSince: held?.since ?? null,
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
      replay,
      size,
    });
    for (const c of mine) rows.push(toRow(c, name, today, c === total ? { held, size } : null));
  }

  const scored = cells.filter((c) => !c.tooFew).length;
  const dates = states
    .filter((s) => s.tierInForce !== null)
    .map((s) => s.pending?.on ?? nextUpgrade(ledger, cadenceKey(s.strategy), today));
  const summary: ScoreboardSummary = {
    asOf: today,
    mode: "shadow",
    states,
    changes,
    cells: { scored, tooFew: cells.length - scored },
    nextStepDate: dates.length ? ([...dates].sort()[0] as string) : null,
  };
  ledger.saveScoreboard(today, rows);
  ledger.setState(BOARD_STATE.tiers, JSON.stringify(inForce));
  if (changes.length)
    ledger.setState(
      BOARD_STATE.changes,
      JSON.stringify([...scoreboardChanges(ledger), ...changes].slice(-KEEP_CHANGES)),
    );
  ledger.setState(BOARD_STATE.latest, JSON.stringify(summary));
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
