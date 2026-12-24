import type { GradedRow, Ledger } from "../core/db.ts";
import type { Bar, DeskConfig, Genes, Recipe } from "../core/types.ts";
import { byDay, lastDays } from "../flow/reviewDays.ts";
import { replay } from "./backtest.ts";

/**
 * The Doctor, borrowed from Life City's hospital. A benched recipe's recent stretch is replayed once as
 * it is and once per single change (one setting nudged one step, never two at once), and the change that
 * would have helped most is named. Code does every number; an AI seat may only explain it in words.
 *
 * The diagnosis is a lead, not a cure: it is measured on the same weeks that got the recipe benched, so
 * it is in-sample. The School (lab/league.ts) breeds that one change as a variant, and the variant must
 * then earn its way back on data it never saw: its own forward record after it was bred.
 */

export const DOCTOR = {
  /** The recipe's latest graded ideas the diagnosis looks at, taken in whole days (flow/reviewDays.ts). */
  window: 40,
  /** The most symbols one diagnosis replays, taken evenly from the list of those that traded. */
  maxSymbols: 60,
  /** Fewer replayed trades than this and the Doctor says too little to go on. */
  minTrades: 10,
  /** A change must beat the recipe as it is by this much R a trade to be named. */
  minGainR: 0.05,
} as const;

/** The one-step changes the Doctor tries: the same steps the league breeds with. */
export const ONE_CHANGES: readonly { label: string; apply: (g: Genes) => Genes | null }[] = [
  { label: "wider stop (+0.25 ATR)", apply: (g) => ({ ...g, stopAtr: round(g.stopAtr + 0.25) }) },
  {
    label: "tighter stop (-0.25 ATR)",
    apply: (g) => (g.stopAtr - 0.25 >= 0.25 ? { ...g, stopAtr: round(g.stopAtr - 0.25) } : null),
  },
  {
    label: "nearer first target (-0.5R)",
    apply: (g) => (g.target1R - 0.5 >= 1 ? { ...g, target1R: round(g.target1R - 0.5) } : null),
  },
  {
    label: "farther first target (+0.5R)",
    apply: (g) => {
      const target1R = round(g.target1R + 0.5);
      return { ...g, target1R, target2R: Math.max(target1R, g.target2R) };
    },
  },
  {
    label: "nearer second target (-0.5R)",
    apply: (g) => (g.target2R - 0.5 >= g.target1R ? { ...g, target2R: round(g.target2R - 0.5) } : null),
  },
  { label: "farther second target (+0.5R)", apply: (g) => ({ ...g, target2R: round(g.target2R + 0.5) }) },
  {
    label: "entry closer in (-0.05 ATR buffer)",
    apply: (g) =>
      g.entryBufferAtr - 0.05 >= 0 ? { ...g, entryBufferAtr: round(g.entryBufferAtr - 0.05) } : null,
  },
  {
    label: "entry farther out (+0.05 ATR buffer)",
    apply: (g) => ({ ...g, entryBufferAtr: round(g.entryBufferAtr + 0.05) }),
  },
  {
    label: "shorter breakout look-back (-5 days)",
    apply: (g) => (g.breakoutLookback - 5 >= 5 ? { ...g, breakoutLookback: g.breakoutLookback - 5 } : null),
  },
  {
    label: "longer breakout look-back (+5 days)",
    apply: (g) => ({ ...g, breakoutLookback: g.breakoutLookback + 5 }),
  },
  // From the trade autopsy: exits that keep more of the best price, and less risk on gappers. The two
  // exit changes need a 3-day hold, and the league promotes only 1-day holds for now (lab/league.ts):
  // they are bred and tracked, but cannot replace the champion yet.
  {
    label: "break-even stop after +1R (held 3+ days)",
    apply: (g) => (g.breakEvenR ? null : { ...g, breakEvenR: 1, holdDays: Math.max(3, g.holdDays ?? 1) }),
  },
  {
    label: "trailing stop instead of targets (held 3+ days)",
    apply: (g) =>
      g.exit === "trail" ? null : { ...g, exit: "trail", holdDays: Math.max(3, g.holdDays ?? 1) },
  },
  { label: "half size on gappers", apply: (g) => (g.gapHalf ? null : { ...g, gapHalf: true }) },
];

function round(x: number): number {
  return Math.round(x * 100) / 100;
}

export interface DiagnosisTry {
  change: string;
  trades: number;
  avgR: number | null;
}

export interface Diagnosis {
  recipeId: string;
  name: string;
  at: string;
  /** The replayed stretch. */
  from: string;
  to: string;
  asIs: { trades: number; avgR: number | null };
  tries: DiagnosisTry[];
  /** The change that helped most by at least `minGainR`, with its genes, or null. */
  best: { change: string; avgR: number; genes: Genes } | null;
  /** One line a person can read. */
  summary: string;
}

const avg = (xs: readonly number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
const fmt = (r: number | null) => (r === null ? "n/a" : `${r >= 0 ? "+" : ""}${r.toFixed(2)}R`);

/** The recipe's filled ideas from its latest whole days, or null when there are too few to judge. */
function stretch(ledger: Ledger, recipeId: string): GradedRow[] | null {
  const filled = ledger.graded({ recipeId }).filter((g) => g.worst.fill !== null);
  const days = lastDays(byDay(filled.map((g) => ({ date: g.worst.tradeDate, r: g.worst.r }))), DOCTOR.window);
  if (!days) return null;
  const dates = new Set(days.map((d) => d.date));
  return filled.filter((g) => dates.has(g.worst.tradeDate));
}

/**
 * The symbols a diagnosis should replay: those the benched ideas came from. A recipe benched on the wide
 * scan's stocks was replayed on the watch list, which it may never have traded. Empty without enough days.
 */
export function doctorSymbols(ledger: Ledger, recipeId: string): string[] {
  const all = [...new Set((stretch(ledger, recipeId) ?? []).map((g) => g.proposal.symbol))].sort();
  if (all.length <= DOCTOR.maxSymbols) return all;
  const step = all.length / DOCTOR.maxSymbols;
  return Array.from({ length: DOCTOR.maxSymbols }, (_, i) => all[Math.floor(i * step)] as string);
}

/** Diagnoses one recipe on the dates of its latest whole days. Null when it has too few to judge. */
export function diagnose(opts: {
  recipe: Recipe;
  ledger: Ledger;
  series: ReadonlyMap<string, readonly Bar[]>;
  regimeBars: readonly Bar[] | null;
  config: DeskConfig;
  now?: Date;
}): Diagnosis | null {
  const { recipe, ledger, series, regimeBars, config } = opts;
  const recent = stretch(ledger, recipe.id);
  if (!recent) return null;
  const dates = recent.map((g) => g.worst.tradeDate).sort();
  const from = dates[0] as string;
  const to = dates.at(-1) as string;
  // Every replay is a try, and goes to the trial ledger so the luck haircut counts it.
  const run = (genes: Genes) => {
    const trades = replay({ ...recipe, genes }, series, config, from, to, regimeBars).filter(
      (t) => t.worst.fill !== null,
    );
    const rs = trades.map((t) => t.worst.r);
    ledger.addTrial({
      recipeId: recipe.id,
      genes: JSON.stringify(genes),
      kind: "doctor",
      dateFrom: from,
      dateTo: to,
      symbols: [...series.keys()].join(","),
      trades: trades.length,
      avgR: avg(rs),
      totalR: rs.reduce((s, r) => s + r, 0),
      avgRBest: avg(trades.map((t) => t.best.r)),
    });
    return { trades: trades.length, avgR: avg(rs) };
  };
  const asIs = run(recipe.genes);
  const tries: DiagnosisTry[] = [];
  let best: Diagnosis["best"] = null;
  for (const c of ONE_CHANGES) {
    const genes = c.apply(recipe.genes);
    if (!genes) continue;
    const r = run(genes);
    tries.push({ change: c.label, ...r });
    if (r.avgR === null || r.trades < DOCTOR.minTrades || asIs.avgR === null) continue;
    if (r.avgR >= asIs.avgR + DOCTOR.minGainR && (best === null || r.avgR > best.avgR))
      best = { change: c.label, avgR: r.avgR, genes };
  }
  const summary =
    asIs.trades < DOCTOR.minTrades
      ? `${recipe.name}: only ${asIs.trades} replayed trades from ${from} to ${to}, too few to diagnose`
      : best
        ? `${recipe.name}: from ${from} to ${to}, a ${best.change} would have made ${fmt(best.avgR)} a trade against ${fmt(asIs.avgR)} as it is (${asIs.trades} trades). In-sample: the School tests it on new data before it counts`
        : `${recipe.name}: from ${from} to ${to}, no single change would have helped by ${DOCTOR.minGainR}R a trade (as it is: ${fmt(asIs.avgR)} over ${asIs.trades} trades). The weakness may be the market, not a setting`;
  return {
    recipeId: recipe.id,
    name: recipe.name,
    at: (opts.now ?? new Date()).toISOString(),
    from,
    to,
    asIs,
    tries,
    best,
    summary,
  };
}

const KEY = "doctor:diagnoses";

/** The latest diagnosis of each recipe. */
export function diagnoses(ledger: Ledger): Record<string, Diagnosis> {
  try {
    return JSON.parse(ledger.getState(KEY) ?? "{}") as Record<string, Diagnosis>;
  } catch {
    return {};
  }
}

export function saveDiagnosis(ledger: Ledger, d: Diagnosis): void {
  ledger.setState(KEY, JSON.stringify({ ...diagnoses(ledger), [d.recipeId]: d }));
}
