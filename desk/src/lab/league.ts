import { recipeId } from "../core/config.ts";
import type { Ledger } from "../core/db.ts";
import type { Bar, DeskConfig, Genes, Recipe, RecipeStatus } from "../core/types.ts";
import { replay } from "./backtest.ts";
import { type MonteCarloResult, monteCarlo } from "./montecarlo.ts";
import { seeded } from "./stats.ts";
import { addMonths } from "./walkforward.ts";

/**
 * The strategy league. Every recipe in desk/recipes, plus variants the league breeds from the
 * champions, competes on the same tests each week. A small set of champions (one a side) sends alerts;
 * everything else is a challenger, graded in shadow. Decisions live in the ledger, so the league runs on
 * its own schedule without editing files; each one is logged with its reason for the changelog.
 *
 * Guards against fooling itself:
 * - the newest months are a hold-out: a challenger must beat the champion there by a clear margin;
 * - it must also hold up on synthetic histories (Monte Carlo), not just the one real past;
 * - its forward record, once it has one, must not be worse than the champion's;
 * - the number of variants is capped, ever and at a time, and every test is logged as a trial.
 */

export const LEAGUE = {
  holdoutMonths: 6,
  minHoldoutTrades: 30,
  /** How far a challenger must beat the champion on the hold-out, in R a trade. */
  promoteMarginR: 0.1,
  /** Share of Monte Carlo runs with a positive average a challenger needs to be promoted. */
  promoteMcShare: 0.7,
  /** Below this share, with a losing hold-out, a challenger is retired. */
  retireMcShare: 0.3,
  maxActiveChallengers: 8,
  maxVariantsEver: 40,
  newVariantsPerRun: 2,
  mcRuns: 50,
} as const;

export interface LeagueChange {
  at: string;
  recipeId: string;
  name: string;
  action: "added" | "promoted" | "demoted" | "retired";
  reason: string;
}

export interface LeagueRow {
  recipeId: string;
  name: string;
  side: "long" | "short";
  status: RecipeStatus;
  holdout: { trades: number; avgR: number | null };
  mc: Pick<MonteCarloResult, "medianAvgR" | "positiveShare" | "p10AvgR">;
  forward: { graded: number; avgR: number | null };
}

export interface LeagueTable {
  at: string;
  from: string;
  to: string;
  holdoutFrom: string;
  rows: LeagueRow[];
  variantsEver: number;
}

const VARIANTS = "league:variants";
const STATUS = "league:status";
const CHANGES = "league:changes";
const TABLE = "league:table";

function readJson<T>(ledger: Ledger, key: string, fallback: T): T {
  const raw = ledger.getState(key);
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

/** The recipes as the league has them: the files, plus bred variants, with the league's status calls. */
export function leagueRecipes(base: readonly Recipe[], ledger: Ledger): Recipe[] {
  const variants = readJson<Recipe[]>(ledger, VARIANTS, []);
  const status = readJson<Record<string, RecipeStatus>>(ledger, STATUS, {});
  const ids = new Set(base.map((r) => r.id));
  return [...base, ...variants.filter((v) => !ids.has(v.id))].map((r) => {
    const s = status[r.id];
    // A file marked retired stays retired: the league can't bring back what a person switched off.
    return s && r.status !== "retired" ? { ...r, status: s } : r;
  });
}

export function leagueChanges(ledger: Ledger): LeagueChange[] {
  return readJson<LeagueChange[]>(ledger, CHANGES, []);
}

export function lastLeagueTable(ledger: Ledger): LeagueTable | null {
  return readJson<LeagueTable | null>(ledger, TABLE, null);
}

const round = (x: number) => Math.round(x * 100) / 100;

/** One gene nudged up or down: small steps around a champion, never a search over everything. */
function mutate(parent: Recipe, rand: () => number, n: number): Recipe {
  const g: Genes = { ...parent.genes };
  const step = rand() < 0.5 ? -1 : 1;
  switch (Math.floor(rand() * 5)) {
    case 0:
      g.stopAtr = Math.max(0.25, round(g.stopAtr + 0.25 * step));
      break;
    case 1:
      g.target1R = Math.max(1, round(g.target1R + 0.5 * step));
      g.target2R = Math.max(g.target1R, g.target2R);
      break;
    case 2:
      g.target2R = Math.max(g.target1R, round(g.target2R + 0.5 * step));
      break;
    case 3:
      g.entryBufferAtr = Math.max(0, round(g.entryBufferAtr + 0.05 * step));
      break;
    default:
      g.breakoutLookback = Math.max(5, g.breakoutLookback + 5 * step);
  }
  const name = `${parent.name.replace(/-v\d+$/, "")}-v${n}`;
  return {
    id: recipeId(name, g),
    name,
    agent: parent.agent,
    status: "challenger",
    horizon: parent.horizon,
    description: `League variant of ${parent.name}.`,
    genes: g,
    parent: parent.id,
  };
}

const avg = (xs: readonly number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);

/**
 * One league round: breed a few variants, test every active recipe, then promote, demote and retire by
 * the rules above. Returns the table and what changed; both are saved in the ledger.
 */
export function runLeague(opts: {
  base: readonly Recipe[];
  ledger: Ledger;
  series: ReadonlyMap<string, readonly Bar[]>;
  regimeBars: readonly Bar[] | null;
  config: DeskConfig;
  from: string;
  to: string;
  now?: Date;
  seed?: number;
}): { table: LeagueTable; changes: LeagueChange[] } {
  const { ledger, series, regimeBars, config, from, to } = opts;
  const at = (opts.now ?? new Date()).toISOString();
  const variants = readJson<Recipe[]>(ledger, VARIANTS, []);
  const status = readJson<Record<string, RecipeStatus>>(ledger, STATUS, {});
  const changes: LeagueChange[] = [];
  const log = (r: Recipe, action: LeagueChange["action"], reason: string) =>
    changes.push({ at, recipeId: r.id, name: r.name, action, reason });

  // Breed: a few new challengers from today's champions, within the caps.
  let recipes = leagueRecipes(opts.base, ledger);
  const rand = seeded(opts.seed ?? variants.length + 1);
  const active = () => recipes.filter((r) => r.status === "challenger").length;
  for (const champ of recipes.filter((r) => r.status === "champion")) {
    for (let k = 0; k < LEAGUE.newVariantsPerRun; k++) {
      if (active() >= LEAGUE.maxActiveChallengers || variants.length >= LEAGUE.maxVariantsEver) break;
      const v = mutate(champ, rand, variants.length + 1);
      if (recipes.some((r) => r.id === v.id)) continue;
      variants.push(v);
      recipes = [...recipes, v];
      log(v, "added", `bred from ${champ.name}: one setting nudged (${diffGenes(champ.genes, v.genes)})`);
    }
  }

  // Test every active recipe the same way, and log each test.
  const holdoutFrom = addMonths(to, -LEAGUE.holdoutMonths);
  const rows: LeagueRow[] = [];
  for (const r of recipes.filter((x) => x.status !== "retired")) {
    const held = replay(r, series, config, holdoutFrom, to, regimeBars).filter((t) => t.worst.fill !== null);
    const mc = monteCarlo(r, series, config, from, to, LEAGUE.mcRuns, 7);
    const fwd = ledger
      .graded({ recipeId: r.id })
      .filter((g) => g.worst.fill !== null)
      .map((g) => g.worst.r);
    const row: LeagueRow = {
      recipeId: r.id,
      name: r.name,
      side: r.genes.side,
      status: r.status,
      holdout: { trades: held.length, avgR: avg(held.map((t) => t.worst.r)) },
      mc: { medianAvgR: mc.medianAvgR, positiveShare: mc.positiveShare, p10AvgR: mc.p10AvgR },
      forward: { graded: fwd.length, avgR: avg(fwd) },
    };
    rows.push(row);
    ledger.addTrial({
      recipeId: r.id,
      genes: JSON.stringify(r.genes),
      kind: "league",
      dateFrom: holdoutFrom,
      dateTo: to,
      symbols: [...series.keys()].join(","),
      trades: held.length,
      avgR: row.holdout.avgR,
      totalR: held.reduce((s, t) => s + t.worst.r, 0),
      avgRBest: mc.medianAvgR,
    });
  }

  // Decide, a side at a time.
  const byId = new Map(recipes.map((r) => [r.id, r]));
  for (const side of ["long", "short"] as const) {
    const champRow = rows.find((x) => x.side === side && x.status === "champion");
    const challengers = rows.filter((x) => x.side === side && x.status === "challenger");
    for (const c of challengers) {
      const weakHoldout = c.holdout.trades >= LEAGUE.minHoldoutTrades && (c.holdout.avgR ?? 0) < 0;
      const weakMc = (c.mc.positiveShare ?? 0) < LEAGUE.retireMcShare;
      const weakForward = c.forward.graded >= 30 && (c.forward.avgR ?? 0) < -0.1;
      if ((weakHoldout && weakMc) || weakForward) {
        status[c.recipeId] = "retired";
        c.status = "retired";
        log(
          byId.get(c.recipeId) as Recipe,
          "retired",
          weakForward
            ? `forward record ${fmt(c.forward.avgR)} a trade over ${c.forward.graded} ideas`
            : `hold-out ${fmt(c.holdout.avgR)} over ${c.holdout.trades} trades and positive in only ${pct(c.mc.positiveShare)} of synthetic histories`,
        );
      }
    }
    if (!champRow) continue;
    const ranked = challengers
      // An open-anchored recipe is graded only: alerts and tickets are drawn from an entry range.
      .filter((c) => c.status === "challenger" && byId.get(c.recipeId)?.genes.anchor !== "open")
      .filter((c) => beats(c, champRow))
      .sort((a, b) => (b.holdout.avgR ?? 0) - (a.holdout.avgR ?? 0));
    const winner = ranked[0];
    if (winner) {
      status[winner.recipeId] = "champion";
      status[champRow.recipeId] = "challenger";
      winner.status = "champion";
      champRow.status = "challenger";
      log(
        byId.get(winner.recipeId) as Recipe,
        "promoted",
        `beat ${champRow.name} on the newest ${LEAGUE.holdoutMonths} months (${fmt(winner.holdout.avgR)} vs ${fmt(champRow.holdout.avgR)} a trade over ${winner.holdout.trades} trades) and was positive in ${pct(winner.mc.positiveShare)} of synthetic histories`,
      );
      log(
        byId.get(champRow.recipeId) as Recipe,
        "demoted",
        `replaced by ${winner.name}; still graded as a challenger`,
      );
    }
  }

  const table: LeagueTable = { at, from, to, holdoutFrom, rows, variantsEver: variants.length };
  ledger.setState(VARIANTS, JSON.stringify(variants));
  ledger.setState(STATUS, JSON.stringify(status));
  ledger.setState(CHANGES, JSON.stringify([...leagueChanges(ledger), ...changes]));
  ledger.setState(TABLE, JSON.stringify(table));
  return { table, changes };
}

/** A challenger beats the champion only by a clear margin on unseen months, on synthetic histories too. */
function beats(c: LeagueRow, champ: LeagueRow): boolean {
  if (c.holdout.trades < LEAGUE.minHoldoutTrades || c.holdout.avgR === null) return false;
  if (c.holdout.avgR < (champ.holdout.avgR ?? 0) + LEAGUE.promoteMarginR) return false;
  if ((c.mc.positiveShare ?? 0) < LEAGUE.promoteMcShare) return false;
  if ((c.mc.medianAvgR ?? 0) <= (champ.mc.medianAvgR ?? Number.NEGATIVE_INFINITY)) return false;
  if (c.forward.graded >= 20 && (c.forward.avgR ?? 0) < (champ.forward.avgR ?? 0)) return false;
  return true;
}

function diffGenes(a: Genes, b: Genes): string {
  return (Object.keys(b) as (keyof Genes)[])
    .filter((k) => a[k] !== b[k])
    .map((k) => `${k} ${a[k]} to ${b[k]}`)
    .join(", ");
}

const fmt = (r: number | null) => (r === null ? "n/a" : `${r >= 0 ? "+" : ""}${r.toFixed(2)}R`);
const pct = (x: number | null) => (x === null ? "n/a" : `${Math.round(x * 100)}%`);

export function leagueLine(c: LeagueChange): string {
  return `LEAGUE: ${c.name} ${c.action}: ${c.reason}.`;
}
