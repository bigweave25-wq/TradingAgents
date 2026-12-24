import { INTRADAY_SUFFIX } from "../core/buckets.ts";
import { recipeId } from "../core/config.ts";
import type { Ledger } from "../core/db.ts";
import type { Bar, DeskConfig, Genes, Recipe, RecipeStatus } from "../core/types.ts";
import { markUpgrade, nextUpgrade, UPGRADE_DAYS, upgradeDue } from "../flow/cadence.ts";
import { PROBATION, startProbation } from "../flow/probation.ts";
import { REVIEW_DAYS } from "../flow/reviewDays.ts";
import { moodAt, moodSeries } from "../risk/mood.ts";
import { replay } from "./backtest.ts";
import { type MonteCarloResult, monteCarlo } from "./montecarlo.ts";
import { type GateBook, gateCells, gateReason } from "./moodGate.ts";
import { compareOnSameDays, PAIRED, type PairedVerdict } from "./paired.ts";
import { bootstrapLowerMean, deflatedSharpe, seeded } from "./stats.ts";
import { tooGood } from "./tooGood.ts";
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
 * - it needs a forward record of its own: at least LEAGUE.forwardMin graded ideas, an average no worse than
 *   the champion's, and a cautious floor above zero. A backtest alone never makes a champion;
 * - the number of variants is capped, ever and at a time, and every test is logged as a trial.
 */

export const LEAGUE = {
  holdoutMonths: 6,
  minHoldoutTrades: 30,
  /** How far a challenger must beat the champion on the hold-out, in R a trade. */
  promoteMarginR: 0.1,
  /**
   * Every variant ever bred is tested on the same newest months, so the best of many looks good by luck.
   * A challenger's hold-out deflated Sharpe, with every variant counted, must reach this.
   */
  promoteDsr: 0.9,
  /** Share of Monte Carlo runs with a positive average a challenger needs to be promoted. */
  promoteMcShare: 0.7,
  /** Below this share, with a losing hold-out, a challenger is retired. */
  retireMcShare: 0.3,
  maxActiveChallengers: 8,
  maxVariantsEver: 40,
  newVariantsPerRun: 2,
  mcRuns: 50,
  /** Once the desk passes its money gate, the league may grow toward 30 to 50 bots. */
  afterGate: { maxActiveChallengers: 40, maxVariantsEver: 160 },
  /** A School variant must earn this many graded ideas of its own, after it was bred, to be promoted. */
  schoolForwardMin: 20,
  /**
   * Every challenger needs this many graded forward (shadow) ideas before it can be promoted, with an
   * average at least the champion's and a cautious floor (5th percentile of resampled averages) above 0.
   */
  forwardMin: 20,
} as const;

/** A course: the Doctor's one change for a benched champion, bred as its own variant. */
export interface Course {
  parentId: string;
  genes: Genes;
  change: string;
  diagnosedTo: string;
}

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
  /**
   * dsr: the chance the hold-out edge is real, with every variant ever bred counted (null: too few trades).
   * tooGood: why the hold-out looks too good to trust (lab/tooGood.ts), or null.
   */
  holdout: { trades: number; avgR: number | null; dsr?: number | null; tooGood?: string | null };
  mc: Pick<MonteCarloResult, "medianAvgR" | "positiveShare" | "p10AvgR">;
  /** floor: a cautious floor for the forward average (lab/stats.ts bootstrapLowerMean), or null. */
  forward: {
    graded: number;
    avgR: number | null;
    floor?: number | null;
    /** The trading days those ideas came from. */
    days?: number;
  };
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

/** Retires a recipe outside a league round (a failed probation), logged like a league call. */
export function retireByReview(ledger: Ledger, recipe: Recipe, reason: string, now = new Date()): void {
  const status = readJson<Record<string, RecipeStatus>>(ledger, STATUS, {});
  status[recipe.id] = "retired";
  ledger.setState(STATUS, JSON.stringify(status));
  const change: LeagueChange = {
    at: now.toISOString(),
    recipeId: recipe.id,
    name: recipe.name,
    action: "retired",
    reason,
  };
  ledger.setState(CHANGES, JSON.stringify([...leagueChanges(ledger), change]));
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
  /** The Doctor's courses for benched champions (lab/doctor.ts). */
  courses?: readonly Course[];
  /** Past the money gate: the bigger caps in LEAGUE.afterGate. */
  gatePassed?: boolean;
  /**
   * SPY's bars reaching far enough back for a full mood on every day of the window (risk/mood.ts
   * moodHistoryStart), so the lab's moods are the ones the live scans read. Defaults to `regimeBars`.
   */
  moodBars?: readonly Bar[] | null;
}): {
  table: LeagueTable;
  changes: LeagueChange[];
  /** The weekly champion-vs-challenger comparisons on the same days, and any promotion waiting its date. */
  upgrades: string[];
  /**
   * Each champion's moods the lab proves it loses in (lab/moodGate.ts), for this week's verdict; null when
   * the evidence could not be worked out (no SPY bars or no trend dial), so the holds in force stand.
   */
  gate: GateBook | null;
} {
  const { ledger, series, regimeBars, config, from, to } = opts;
  const at = (opts.now ?? new Date()).toISOString();
  const variants = readJson<Recipe[]>(ledger, VARIANTS, []);
  const status = readJson<Record<string, RecipeStatus>>(ledger, STATUS, {});
  const changes: LeagueChange[] = [];
  const upgrades: string[] = [];
  const log = (r: Recipe, action: LeagueChange["action"], reason: string) =>
    changes.push({ at, recipeId: r.id, name: r.name, action, reason });

  // Breed: a few new challengers from today's champions, within the caps.
  let recipes = leagueRecipes(opts.base, ledger);
  const rand = seeded(opts.seed ?? variants.length + 1);
  const active = () => recipes.filter((r) => r.status === "challenger").length;
  const maxActive = opts.gatePassed ? LEAGUE.afterGate.maxActiveChallengers : LEAGUE.maxActiveChallengers;
  const maxEver = opts.gatePassed ? LEAGUE.afterGate.maxVariantsEver : LEAGUE.maxVariantsEver;
  // School first: each benched champion's diagnosed change becomes one variant, within the same caps.
  for (const course of opts.courses ?? []) {
    if (active() >= maxActive || variants.length >= maxEver) break;
    const parent = recipes.find((r) => r.id === course.parentId);
    if (!parent) continue;
    const name = `${parent.name.replace(/-(v|school)\d+$/, "")}-school${variants.length + 1}`;
    const v: Recipe = {
      id: recipeId(name, course.genes),
      name,
      agent: parent.agent,
      status: "challenger",
      horizon: parent.horizon,
      description: `School variant of ${parent.name}: ${course.change}, from the Doctor's diagnosis.`,
      genes: course.genes,
      parent: parent.id,
      school: { change: course.change, diagnosedTo: course.diagnosedTo, bredAt: at },
    };
    if (recipes.some((r) => r.genes && JSON.stringify(r.genes) === JSON.stringify(v.genes))) continue;
    variants.push(v);
    recipes = [...recipes, v];
    log(v, "added", `School: ${course.change} for benched ${parent.name}; must prove it on new data`);
  }
  for (const champ of recipes.filter((r) => r.status === "champion")) {
    for (let k = 0; k < LEAGUE.newVariantsPerRun; k++) {
      if (active() >= maxActive || variants.length >= maxEver) break;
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
    const filled = ledger.graded({ recipeId: r.id }).filter((g) => g.worst.fill !== null);
    const fwd = filled.map((g) => g.worst.r);
    const fwdDays = new Set(filled.map((g) => g.worst.tradeDate)).size;
    const row: LeagueRow = {
      recipeId: r.id,
      name: r.name,
      side: r.genes.side,
      status: r.status,
      holdout: {
        trades: held.length,
        avgR: avg(held.map((t) => t.worst.r)),
        tooGood: tooGood(held.map((t) => t.worst)),
        dsr: holdoutDsr(
          held.map((t) => t.worst.r),
          variants.length + 1,
        ),
      },
      mc: { medianAvgR: mc.medianAvgR, positiveShare: mc.positiveShare, p10AvgR: mc.p10AvgR },
      forward: { graded: fwd.length, avgR: avg(fwd), floor: bootstrapLowerMean(fwd), days: fwdDays },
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
      // Retiring is for good, so one bad day full of ideas is not enough for it.
      const weakForward =
        c.forward.graded >= 30 && (c.forward.days ?? 0) >= REVIEW_DAYS && (c.forward.avgR ?? 0) < -0.1;
      if ((weakHoldout && weakMc) || weakForward) {
        status[c.recipeId] = "retired";
        c.status = "retired";
        log(
          byId.get(c.recipeId) as Recipe,
          "retired",
          weakForward
            ? `forward record ${fmt(c.forward.avgR)} a trade over ${c.forward.graded} ideas on ${c.forward.days} days`
            : `hold-out ${fmt(c.holdout.avgR)} over ${c.holdout.trades} trades and positive in only ${pct(c.mc.positiveShare)} of synthetic histories`,
        );
      }
    }
    if (!champRow) continue;
    const ranked = challengers
      // Graded only: an open-anchored recipe (alerts and tickets are drawn from an entry range), and a
      // swing hold (tickets are day trades for now; its record shows which hold length earns most).
      .filter((c) => {
        const g = byId.get(c.recipeId)?.genes;
        return c.status === "challenger" && g?.anchor !== "open" && (g?.holdDays ?? 1) === 1;
      })
      .filter((c) => beats(c, champRow, byId.get(c.recipeId)))
      .sort((a, b) => (b.holdout.avgR ?? 0) - (a.holdout.avgR ?? 0));
    // Weekly review, monthly upgrades: the comparison is made and reported every week, but a strategy
    // family changes champion at most once per UPGRADE_DAYS, and only for a challenger that also beat the
    // champion on the same days (lab/paired.ts).
    upgrades.push(
      ...upgradeSide({
        ledger,
        status,
        champ: champRow,
        challengers,
        ranked,
        byId,
        log,
        today: at.slice(0, 10),
        now: opts.now,
      }),
    );
  }

  // The mood gate's evidence: each champion replayed over the whole window, every trade tagged with the
  // mood of its signal day (bars up to that day only), and its forward graded ideas (morning and intraday,
  // shadow ones included) with their stored moods as the live check. No SPY bars: no verdict this week.
  const moodBars = opts.moodBars ?? regimeBars;
  let gate: GateBook | null = null;
  if (moodBars && config.regime) {
    gate = {};
    const series = moodSeries(moodBars, config.regime.days);
    const dates = [...series.keys()];
    const graded = ledger.graded().filter((g) => g.worst.fill !== null);
    const stored = ledger.moods();
    for (const r of recipes.filter((x) => x.status === "champion" || status[x.id] === "champion")) {
      if (status[r.id] && status[r.id] !== "champion") continue;
      const trades = replay(r, opts.series, config, from, to, regimeBars ?? moodBars)
        .filter((t) => t.worst.fill !== null)
        .map((t) => ({
          date: t.worst.tradeDate,
          r: t.worst.r,
          mood: moodAt(series, dates, t.proposal.basedOn)?.label ?? "unknown",
        }));
      const forward = graded
        .filter((g) => g.proposal.recipeId === r.id || g.proposal.recipeId === `${r.id}${INTRADAY_SUFFIX}`)
        .map((g) => ({
          date: g.worst.tradeDate,
          r: g.worst.r,
          mood: stored.get(g.proposal.id)?.label ?? "unknown",
        }));
      const held = Object.fromEntries(
        gateCells(trades, forward)
          .filter((c) => c.holds)
          .map((c) => [c.mood, gateReason(r.name, c)]),
      );
      if (Object.keys(held).length) gate[r.id] = held;
    }
  }

  const table: LeagueTable = { at, from, to, holdoutFrom, rows, variantsEver: variants.length };
  ledger.setState(VARIANTS, JSON.stringify(variants));
  ledger.setState(STATUS, JSON.stringify(status));
  ledger.setState(CHANGES, JSON.stringify([...leagueChanges(ledger), ...changes]));
  ledger.setState(TABLE, JSON.stringify(table));
  return { table, changes, upgrades, gate };
}

/**
 * One side's monthly upgrade. Every week: each challenger's same-days comparison against the champion is
 * reported. The decision itself is made once per upgrade window: on a decision day (the family hasn't
 * changed champion, or decided, in the last UPGRADE_DAYS), the best challenger that passed the league's
 * tests (`ranked`, best first) and also beat the champion on the same days (lab/paired.ts, its alpha split
 * across the ranked challengers) replaces it. A decision that really looked (enough pairs and months for
 * the t to count) uses up the window whatever it found, so a challenger can't win by being looked at every
 * week until a lucky one. Between decision days the report says when the next one is. Returns the lines.
 */
export function upgradeSide(opts: {
  ledger: Ledger;
  status: Record<string, RecipeStatus>;
  champ: LeagueRow;
  challengers: readonly LeagueRow[];
  ranked: readonly LeagueRow[];
  byId: ReadonlyMap<string, Recipe>;
  log: (r: Recipe, action: LeagueChange["action"], reason: string) => void;
  today: string;
  now?: Date | undefined;
}): string[] {
  const { ledger, status, champ, byId, log, today } = opts;
  const lines: string[] = [];
  const family = familyOf(byId.get(champ.recipeId) as Recipe);
  const decisionKey = `${family}:decision`;
  const tests = Math.max(1, opts.ranked.length);
  for (const c of opts.challengers.filter((x) => x.status === "challenger")) {
    const v = compareOnSameDays(ledger, c.recipeId, champ.recipeId, tests);
    if (v.pairs === 0) continue;
    lines.push(`SAME DAYS: ${c.name} vs ${champ.name}: ${pairedLine(v)}.`);
  }
  const due = upgradeDue(ledger, family, today) && upgradeDue(ledger, decisionKey, today);
  const next = [nextUpgrade(ledger, family, today), nextUpgrade(ledger, decisionKey, today)].sort().at(-1);
  let looked = false;
  for (const winner of opts.ranked) {
    const v = compareOnSameDays(ledger, winner.recipeId, champ.recipeId, tests);
    if (due && v.tested) looked = true;
    if (!v.ok) {
      lines.push(
        `UPGRADE: ${winner.name} passes the league's tests but not the same-days comparison yet (${v.why}).`,
      );
      continue;
    }
    if (!due) {
      lines.push(
        `UPGRADE: ${winner.name} clears the same-days bar this week; the next decision for this family is on ${next} (one decision and at most one change per ${UPGRADE_DAYS} days a strategy family).`,
      );
      break;
    }
    promote({ ledger, status, winner, champ, byId, log, now: opts.now, paired: v });
    markUpgrade(ledger, family, today);
    break;
  }
  if (looked) markUpgrade(ledger, decisionKey, today);
  return lines;
}

/** A strategy family: one agent's champion slot on one side. Upgrades are paced per family. */
export function familyOf(recipe: Pick<Recipe, "agent" | "genes">): string {
  return `${recipe.agent}-${recipe.genes.side}`;
}

function pairedLine(v: PairedVerdict): string {
  const diff = v.meanDiff === null ? "n/a" : fmt(v.meanDiff);
  const head = `${v.pairs} trades paired over ${v.months} months, ${diff} a trade, t ${v.t === null ? "n/a" : v.t.toFixed(1)}`;
  return v.ok
    ? `${head}; clears the same-days bar`
    : `${head}; not yet: ${v.why} (needs ${PAIRED.minPairs}+ pairs over ${PAIRED.minMonths}+ months and t ${v.needT.toFixed(1)}+)`;
}

/**
 * Crowns a winner: it becomes the champion, the old champion goes back to being a challenger, and the
 * winner starts on probation (half size for its next PROBATION.ideas graded ideas). Both calls are logged
 * with their reasons, and the weekly league report sends them to Telegram.
 */
export function promote(opts: {
  ledger: Ledger;
  status: Record<string, RecipeStatus>;
  winner: LeagueRow;
  champ: LeagueRow;
  byId: ReadonlyMap<string, Recipe>;
  log: (r: Recipe, action: LeagueChange["action"], reason: string) => void;
  now?: Date | undefined;
  /** The same-days comparison it won (lab/paired.ts), for the reason. */
  paired?: PairedVerdict;
}): void {
  const { ledger, status, winner, champ, byId, log } = opts;
  const sameDays = opts.paired
    ? `, beat it on the same days by ${fmt(opts.paired.meanDiff)} a trade over ${opts.paired.pairs} paired trades (t ${opts.paired.t?.toFixed(1)})`
    : "";
  status[winner.recipeId] = "champion";
  status[champ.recipeId] = "challenger";
  winner.status = "champion";
  champ.status = "challenger";
  log(
    byId.get(winner.recipeId) as Recipe,
    "promoted",
    `beat ${champ.name} on the newest ${LEAGUE.holdoutMonths} months (${fmt(winner.holdout.avgR)} vs ${fmt(champ.holdout.avgR)} a trade over ${winner.holdout.trades} trades), was positive in ${pct(winner.mc.positiveShare)} of synthetic histories, and made ${fmt(winner.forward.avgR)} a trade over ${winner.forward.graded} forward ideas${sameDays}. On probation: half size for its next ${PROBATION.ideas} graded ideas`,
  );
  log(
    byId.get(champ.recipeId) as Recipe,
    "demoted",
    `replaced by ${winner.name}; still graded as a challenger`,
  );
  // Every new champion starts on probation, not only School graduates.
  startProbation(
    ledger,
    winner.recipeId,
    winner.forward.graded,
    byId.get(winner.recipeId)?.school ? "School graduate" : "promoted by the league",
    opts.now,
  );
}

/** The hold-out deflated Sharpe with `trials` variants counted, rounded, or null when too few trades. */
export function holdoutDsr(rs: readonly number[], trials: number): number | null {
  const d = deflatedSharpe(rs, Math.max(1, trials));
  return d ? Math.round(d.probability * 1000) / 1000 : null;
}

/** A challenger beats the champion only by a clear margin on unseen months, on synthetic histories too. */
export function beats(c: LeagueRow, champ: LeagueRow, recipe?: Recipe): boolean {
  // A School variant was shaped on its parent's recent weeks, which the hold-out also covers. Its final
  // test is its own forward record: ideas graded after it was bred, on data it never saw.
  if (recipe?.school) {
    if (c.forward.graded < LEAGUE.schoolForwardMin || (c.forward.avgR ?? 0) <= 0) return false;
    if (c.forward.avgR !== null && champ.forward.avgR !== null && c.forward.avgR < champ.forward.avgR)
      return false;
  }
  if (c.holdout.trades < LEAGUE.minHoldoutTrades || c.holdout.avgR === null) return false;
  if (c.holdout.tooGood) return false;
  if (c.holdout.avgR < (champ.holdout.avgR ?? 0) + LEAGUE.promoteMarginR) return false;
  if ((c.holdout.dsr ?? 0) < LEAGUE.promoteDsr) return false;
  if ((c.mc.positiveShare ?? 0) < LEAGUE.promoteMcShare) return false;
  if ((c.mc.medianAvgR ?? 0) <= (champ.mc.medianAvgR ?? Number.NEGATIVE_INFINITY)) return false;
  // A backtest alone never makes a champion: it needs a forward record of its own, at least as good as
  // the champion's, whose cautious floor clears zero.
  if (c.forward.graded < LEAGUE.forwardMin || c.forward.avgR === null) return false;
  if (c.forward.avgR < (champ.forward.avgR ?? 0)) return false;
  if (c.forward.floor === undefined || c.forward.floor === null || c.forward.floor <= 0) return false;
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
