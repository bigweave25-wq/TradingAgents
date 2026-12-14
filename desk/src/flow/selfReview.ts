import type { Ledger } from "../core/db.ts";
import type { Recipe } from "../core/types.ts";
import { bootstrapLowerMean } from "../lab/stats.ts";

/** How many of a recipe's latest graded ideas the self-review looks at. */
export const REVIEW_WINDOW = 20;
/** Graded ideas a challenger needs before the desk suggests promoting it. */
export const PROMOTE_MIN = 30;

export interface SelfReviewNote {
  recipeId: string;
  name: string;
  action: "benched" | "reinstated" | "drifting" | "suggest promotion";
  reason: string;
}

const benchKey = (id: string) => `benched:${id}`;
const driftKey = (id: string) => `drift:${id}`;
const suggestKey = (id: string) => `suggested:${id}`;

/** A champion the self-review has benched: its ideas are graded in shadow and never alerted. */
export function isBenched(ledger: Ledger, recipeId: string): boolean {
  return ledger.getState(benchKey(recipeId)) !== null && ledger.getState(benchKey(recipeId)) !== "";
}

const avg = (xs: readonly number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
const fmt = (r: number) => `${r >= 0 ? "+" : ""}${r.toFixed(2)}R`;

/**
 * The desk checking its own work after each grading, on forward results only (every graded idea,
 * alerted, turned down or shadow, so a benched recipe keeps a record it can recover on):
 * - a champion whose last 20 filled ideas average below zero is benched; it is reinstated once that
 *   average is back above zero. Benching only ever stops alerts, so it is safe to do automatically.
 * - a champion trading well below its own backtest (by more than two standard errors) is flagged.
 * - a challenger with 30+ filled ideas whose cautious floor is above zero and that beats the champion on
 *   the same side is suggested for promotion. Promotion is never automatic: a person edits the recipe.
 * Each note is sent once, when the state changes.
 */
export function selfReview(ledger: Ledger, recipes: readonly Recipe[]): SelfReviewNote[] {
  const notes: SelfReviewNote[] = [];
  const results = new Map<string, number[]>();
  for (const r of recipes) {
    if (r.status === "retired") continue;
    results.set(
      r.id,
      ledger
        .graded({ recipeId: r.id })
        .filter((g) => g.worst.fill !== null)
        .map((g) => g.worst.r),
    );
  }
  for (const r of recipes) {
    const rs = results.get(r.id);
    if (!rs) continue;
    const recent = rs.slice(-REVIEW_WINDOW);
    if (r.status === "champion" && recent.length >= REVIEW_WINDOW) {
      const rolling = avg(recent);
      const benched = isBenched(ledger, r.id);
      if (!benched && rolling < 0) {
        const reason = `its last ${REVIEW_WINDOW} graded ideas average ${fmt(rolling)}`;
        ledger.setState(benchKey(r.id), reason);
        notes.push({ recipeId: r.id, name: r.name, action: "benched", reason });
      } else if (benched && rolling > 0) {
        ledger.setState(benchKey(r.id), "");
        notes.push({
          recipeId: r.id,
          name: r.name,
          action: "reinstated",
          reason: `its last ${REVIEW_WINDOW} graded ideas are back to ${fmt(rolling)}`,
        });
      }
      const trial = ledger.trials(r.id).at(-1);
      if (trial && trial.avgR !== null && trial.trades >= 30) {
        const sd = Math.sqrt(avg(recent.map((x) => (x - rolling) ** 2)));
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
          const cr = results.get(c.id) ?? [];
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
          reason: `${rs.length} graded ideas at ${fmt(mine)}, cautious floor ${fmt(floor)}, ahead of the ${r.genes.side} champion. To promote it, set its status to champion in desk/recipes.`,
        });
      }
    }
  }
  return notes;
}

export function selfReviewLine(n: SelfReviewNote): string {
  return `SELF-REVIEW: ${n.name} ${n.action}: ${n.reason}.`;
}
