import type { Ledger } from "../core/db.ts";

/**
 * Probation, borrowed from Life City: a recipe coming back (reinstated after a bench, or a School
 * graduate promoted to champion) trades at half size for its next `ideas` graded ideas, taken in whole days
 * and over at least REVIEW_DAYS of them (flow/reviewDays.ts). If those average above zero it is off probation; if not, it failed. What happens then is selfReview's call.
 */
export const PROBATION = { ideas: 10, sizeFactor: 0.5 } as const;

export interface ProbationEntry {
  /** How many filled graded ideas the recipe had when probation began. */
  startCount: number;
  since: string;
  why: string;
}

const KEY = "probation";

export function probations(ledger: Ledger): Record<string, ProbationEntry> {
  try {
    return JSON.parse(ledger.getState(KEY) ?? "{}") as Record<string, ProbationEntry>;
  } catch {
    return {};
  }
}

export function startProbation(
  ledger: Ledger,
  recipeId: string,
  startCount: number,
  why: string,
  now = new Date(),
): void {
  ledger.setState(
    KEY,
    JSON.stringify({ ...probations(ledger), [recipeId]: { startCount, since: now.toISOString(), why } }),
  );
}

export function endProbation(ledger: Ledger, recipeId: string): void {
  const all = probations(ledger);
  delete all[recipeId];
  ledger.setState(KEY, JSON.stringify(all));
}

/** The recipes on probation now, for the Risk Desk's half size. */
export function onProbation(ledger: Ledger): ReadonlySet<string> {
  return new Set(Object.keys(probations(ledger)));
}
