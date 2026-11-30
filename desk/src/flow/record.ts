import type { Ledger, TrialRow } from "../core/db.ts";

/** A setup's graded record: its real forward results, never the AI's opinion of itself. */
export interface SetupRecord {
  graded: number;
  avgR: number | null;
  grade: "A" | "B" | "C" | "D" | null;
  confidence: "High" | "Medium" | "Low" | "Unproven";
  lastTrial: TrialRow | null;
}

/** Graded calls needed before a setup earns a letter grade. */
export const MIN_GRADED = 20;

export function gradeFor(avgR: number): "A" | "B" | "C" | "D" {
  if (avgR >= 0.3) return "A";
  if (avgR >= 0.1) return "B";
  if (avgR > -0.1) return "C";
  return "D";
}

/** The record of a recipe's alerts that traded (filled), graded the pessimistic way. */
export function recipeRecord(ledger: Ledger, recipeId: string): SetupRecord {
  const filled = ledger.graded({ recipeId, alertedOnly: true }).filter((g) => g.worst.fill !== null);
  const trials = ledger.trials(recipeId);
  const lastTrial = trials[trials.length - 1] ?? null;
  if (filled.length === 0) return { graded: 0, avgR: null, grade: null, confidence: "Unproven", lastTrial };
  const avgR = filled.reduce((sum, g) => sum + g.worst.r, 0) / filled.length;
  if (filled.length < MIN_GRADED)
    return { graded: filled.length, avgR, grade: null, confidence: "Unproven", lastTrial };
  const grade = gradeFor(avgR);
  const confidence = grade === "A" ? "High" : grade === "B" ? "Medium" : "Low";
  return { graded: filled.length, avgR, grade, confidence, lastTrial };
}
