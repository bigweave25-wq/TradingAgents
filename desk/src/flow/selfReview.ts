import type { Ledger } from "../core/db.ts";
import type { Recipe } from "../core/types.ts";
import { retireByReview } from "../lab/league.ts";
import { bootstrapLowerMean } from "../lab/stats.ts";
import { type LearningEntry, type LearningKind, logLearning } from "../report/learningLog.ts";
import { endProbation, PROBATION, probations, startProbation } from "./probation.ts";
import { byDay, type DatedR, dayAverage, firstDays, ideasIn, lastDays } from "./reviewDays.ts";

/**
 * The fewest of a recipe's latest graded ideas the self-review looks at. It reads whole days, at least
 * REVIEW_DAYS of them, until it has this many (flow/reviewDays.ts).
 */
export const REVIEW_WINDOW = 20;
/** A champion that falls this many R below its best live total is benched (the kill rule). */
export const KILL_DRAWDOWN_R = 8;
/** Graded ideas a challenger needs before the self-review flags it as a promotion candidate. */
export const PROMOTE_MIN = 30;

export interface SelfReviewNote {
  recipeId: string;
  name: string;
  action:
    | "benched"
    | "reinstated"
    | "drifting"
    | "suggest promotion"
    | "passed probation"
    | "failed probation";
  reason: string;
}

/** How far the running total of R now sits below its best (0 at a new high). Pass one total per day. */
export function belowBest(rs: readonly number[]): number {
  let total = 0;
  let best = 0;
  for (const r of rs) {
    total += r;
    best = Math.max(best, total);
  }
  return Math.round((best - total) * 100) / 100;
}

const benchKey = (id: string) => `benched:${id}`;
const driftKey = (id: string) => `drift:${id}`;
const suggestKey = (id: string) => `suggested:${id}`;

/** A champion the self-review has benched: its ideas are graded in shadow and never alerted. */
export function isBenched(ledger: Ledger, recipeId: string): boolean {
  return ledger.getState(benchKey(recipeId)) !== null && ledger.getState(benchKey(recipeId)) !== "";
}

/** Why a recipe is benched, or "" when it isn't. */
export function benchReason(ledger: Ledger, recipeId: string): string {
  return ledger.getState(benchKey(recipeId)) ?? "";
}

const avg = (xs: readonly number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
const fmt = (r: number) => `${r >= 0 ? "+" : ""}${r.toFixed(2)}R`;

/**
 * The desk checking its own work after each grading, on forward results only (every graded idea,
 * alerted, turned down or shadow, so a benched recipe keeps a record it can recover on):
 * - a champion whose latest whole days (20 or more filled ideas over 5 or more days, every day counted
 *   once) average below zero is benched; it is reinstated once that average is back above zero and it is
 *   less than KILL_DRAWDOWN_R below its best. Benching only ever stops alerts, so it is safe to do
 *   automatically.
 * - a champion trading well below its own backtest (by more than two standard errors) is flagged.
 * - a challenger with 30+ filled ideas whose cautious floor is above zero and that beats the champion on
 *   the same side is flagged as a promotion candidate. Only the league promotes (lab/league.ts), on
 *   Saturdays, and it checks this same forward record; a recipe file is never edited for it.
 * Each note is sent once, when the state changes, and kept in the learning log (report/learningLog.ts).
 */
export function selfReview(ledger: Ledger, recipes: readonly Recipe[], now = new Date()): SelfReviewNote[] {
  const notes: SelfReviewNote[] = [];
  const results = new Map<string, DatedR[]>();
  for (const r of recipes) {
    if (r.status === "retired") continue;
    results.set(
      r.id,
      ledger
        .graded({ recipeId: r.id })
        .filter((g) => g.worst.fill !== null)
        .sort((a, b) => a.worst.tradeDate.localeCompare(b.worst.tradeDate))
        .map((g) => ({ date: g.worst.tradeDate, r: g.worst.r })),
    );
  }
  for (const r of recipes) {
    const dated = results.get(r.id);
    if (!dated) continue;
    const rs = dated.map((x) => x.r);
    const days = byDay(dated);
    const recent = lastDays(days, REVIEW_WINDOW);
    // The kill rule: a champion now KILL_DRAWDOWN_R below its best live total is benched at once.
    // Read at each day's end: within a day the ideas have no order, so no high or low is made of one.
    const fall = belowBest(days.map((d) => d.rs.reduce((a, b) => a + b, 0)));
    if (r.status === "champion" && !isBenched(ledger, r.id) && fall >= KILL_DRAWDOWN_R) {
      const reason = `it fell ${fall.toFixed(1)}R below its best (the limit is ${KILL_DRAWDOWN_R}R)`;
      ledger.setState(benchKey(r.id), reason);
      notes.push({ recipeId: r.id, name: r.name, action: "benched", reason });
      continue;
    }
    if (r.status === "champion" && recent) {
      const rolling = dayAverage(recent) as number;
      const window = `${ideasIn(recent)} graded ideas over ${recent.length} days`;
      const benched = isBenched(ledger, r.id);
      if (!benched && rolling < 0) {
        const reason = `its last ${window} average ${fmt(rolling)}`;
        ledger.setState(benchKey(r.id), reason);
        notes.push({ recipeId: r.id, name: r.name, action: "benched", reason });
      } else if (benched && rolling > 0 && fall < KILL_DRAWDOWN_R) {
        // Back only once it is also out of the kill rule's hole; otherwise the next scan would bench it
        // again and every reinstatement would restart its probation.
        ledger.setState(benchKey(r.id), "");
        startProbation(ledger, r.id, rs.length, "reinstated after a bench");
        notes.push({
          recipeId: r.id,
          name: r.name,
          action: "reinstated",
          reason: `its last ${window} are back to ${fmt(rolling)}; on probation at half size for its next ${PROBATION.ideas} graded ideas`,
        });
      }
      const trial = ledger.trials(r.id).at(-1);
      if (trial && trial.avgR !== null && trial.trades >= 30) {
        const sd = Math.sqrt(avg(recent.map((d) => (avg(d.rs) - rolling) ** 2)));
        const drifting = rolling < trial.avgR - (2 * sd) / Math.sqrt(recent.length);
        const flagged = ledger.getState(driftKey(r.id)) === "yes";
        if (drifting && !flagged)
          notes.push({
            recipeId: r.id,
            name: r.name,
            action: "drifting",
            reason: `live ${fmt(rolling)} a trade against ${fmt(trial.avgR)} in its backtest, more than two standard errors apart`,
          });
        if (drifting !== flagged) ledger.setState(driftKey(r.id), drifting ? "yes" : "");
      }
    }
    if (
      r.status === "challenger" &&
      rs.length >= PROMOTE_MIN &&
      ledger.getState(suggestKey(r.id)) !== "yes"
    ) {
      const floor = bootstrapLowerMean(rs);
      const champs = recipes.filter((c) => c.status === "champion" && c.genes.side === r.genes.side);
      const best = Math.max(
        ...champs.map((c) => {
          const cr = (results.get(c.id) ?? []).map((x) => x.r);
          return cr.length ? avg(cr) : Number.NEGATIVE_INFINITY;
        }),
        Number.NEGATIVE_INFINITY,
      );
      const mine = avg(rs);
      if (floor !== null && floor > 0 && mine > best) {
        ledger.setState(suggestKey(r.id), "yes");
        notes.push({
          recipeId: r.id,
          name: r.name,
          action: "suggest promotion",
          reason: `${rs.length} graded ideas at ${fmt(mine)}, cautious floor ${fmt(floor)}, ahead of the ${r.genes.side} champion. The league decides on Saturdays, from this same forward record; nothing to edit.`,
        });
      }
    }
  }
  // Probation: half size for the next few graded ideas, then a verdict.
  for (const [id, entry] of Object.entries(probations(ledger))) {
    const r = recipes.find((x) => x.id === id);
    const rs = results.get(id);
    if (!r || !rs) {
      endProbation(ledger, id);
      continue;
    }
    const trial = firstDays(byDay(rs.slice(entry.startCount)), PROBATION.ideas);
    if (!trial) continue;
    const mean = dayAverage(trial) as number;
    const over = `${ideasIn(trial)} probation ideas over ${trial.length} days`;
    endProbation(ledger, id);
    if (mean > 0) {
      notes.push({
        recipeId: id,
        name: r.name,
        action: "passed probation",
        reason: `${fmt(mean)} a trade over its ${over}; back to full size`,
      });
      continue;
    }
    // Slipped again. Retire it when another champion holds its side; otherwise bench it, so its side is
    // never left without a recipe to come back.
    const other = recipes.some(
      (c) =>
        c.id !== id && c.status === "champion" && c.genes.side === r.genes.side && !isBenched(ledger, c.id),
    );
    const why = `${fmt(mean)} a trade over its ${over}`;
    if (r.status === "champion" && other) retireByReview(ledger, r, `failed probation: ${why}`);
    else ledger.setState(benchKey(id), `failed probation: ${why}`);
    notes.push({
      recipeId: id,
      name: r.name,
      action: "failed probation",
      reason: r.status === "champion" && other ? `${why}; retired` : `${why}; benched again`,
    });
  }
  logLearning(
    ledger,
    notes.map((n) => learningEntry(n, now)),
  );
  return notes;
}

const NOTE_KIND: Record<SelfReviewNote["action"], LearningKind> = {
  benched: "benched",
  reinstated: "reinstated",
  drifting: "drifting",
  "suggest promotion": "candidate",
  "passed probation": "probation",
  "failed probation": "probation",
};

/** A self-review note as a learning-log entry. */
export function learningEntry(n: SelfReviewNote, now = new Date()): LearningEntry {
  const text = n.action.endsWith("probation") ? `${n.action.split(" ")[0]}: ${n.reason}` : n.reason;
  return { on: now.toISOString().slice(0, 10), kind: NOTE_KIND[n.action], subject: n.name, text };
}

export function selfReviewLine(n: SelfReviewNote): string {
  return `SELF-REVIEW: ${n.name} ${n.action}: ${n.reason}.`;
}
