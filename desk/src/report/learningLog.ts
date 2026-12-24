import type { GradedRow, Ledger } from "../core/db.ts";
import type { Recipe } from "../core/types.ts";
import { byDay, type DatedR, type DayResults, dayAverage, ideasIn, lastDays } from "../flow/reviewDays.ts";

/**
 * The learning log: one dated, plain-English line for every call the desk's own learning loop makes, so
 * there is one place to read what the desk learned from its record and what it did about it. The loop
 * itself lives elsewhere (flow/selfReview.ts, lab/league.ts, lab/doctor.ts, lab/council.ts); this file
 * only keeps and reads its record. Nothing here sizes, alerts, approves or changes a recipe.
 *
 * Each line names a strategy and its numbers in R, never a ticker, a fill or a chat id, so the lessons
 * page can show it on the public dashboard as the league page already shows the league's calls.
 */
export type LearningKind =
  | "benched"
  | "reinstated"
  | "drifting"
  | "candidate"
  | "probation"
  | "league"
  | "doctor"
  | "council"
  | "experiment"
  | "score";

export interface LearningEntry {
  /** The day the call was made, YYYY-MM-DD (UTC). */
  on: string;
  kind: LearningKind;
  /** The strategy, seat or check it is about. */
  subject: string;
  text: string;
}

const KEY = "learning:log";
/** The newest entries kept; older ones fall off the end. */
export const LOG_MAX = 600;

export function learningLog(ledger: Ledger): LearningEntry[] {
  try {
    const raw = JSON.parse(ledger.getState(KEY) ?? "[]") as unknown;
    return Array.isArray(raw) ? (raw as LearningEntry[]) : [];
  } catch {
    return [];
  }
}

const sameEntry = (a: LearningEntry, b: LearningEntry) =>
  a.on === b.on && a.kind === b.kind && a.subject === b.subject && a.text === b.text;

/**
 * Adds entries to the log, oldest first. The same entry on the same day is kept once, so a run done twice
 * logs nothing twice. Never throws: a log that can't be written must not stop the run that called it.
 */
export function logLearning(ledger: Ledger, entries: readonly LearningEntry[]): void {
  if (entries.length === 0) return;
  try {
    const all = learningLog(ledger);
    for (const e of entries) {
      if (!e.text.trim()) continue;
      if (!all.some((x) => sameEntry(x, e))) all.push({ ...e, text: e.text.trim() });
    }
    ledger.setState(KEY, JSON.stringify(all.slice(-LOG_MAX)));
  } catch (error) {
    console.error(`  learning log: ${(error as Error).message}`);
  }
}

const day = (d: Date) => d.toISOString().slice(0, 10);

/** The day `days` before `on` (YYYY-MM-DD). */
function daysBefore(on: string, days: number): string {
  const d = new Date(`${on}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - days);
  return day(d);
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
/** "Dec 21" from "2026-12-21". */
export function shortDate(on: string): string {
  const [, m, d] = on.split("-");
  return `${MONTHS[Number(m) - 1] ?? m} ${Number(d)}`;
}

const KIND_WORDS: Record<LearningKind, string> = {
  benched: "benched",
  reinstated: "back from the bench",
  drifting: "trading below its backtest",
  candidate: "promotion candidate",
  probation: "probation",
  league: "league",
  doctor: "Doctor",
  council: "council",
  experiment: "forward test",
  score: "trade score",
};

/** One entry as a short line. */
export function entryLine(e: LearningEntry): string {
  return `${shortDate(e.on)}, ${KIND_WORDS[e.kind]}: ${e.subject}: ${e.text}`;
}

/** Graded ideas that filled, oldest first, per recipe id. */
function filledByRecipe(graded: readonly GradedRow[]): Map<string, DatedR[]> {
  const out = new Map<string, DatedR[]>();
  const sorted = graded
    .filter((g) => g.worst.fill !== null)
    .sort((a, b) => a.worst.tradeDate.localeCompare(b.worst.tradeDate));
  for (const g of sorted) {
    const list = out.get(g.proposal.recipeId) ?? [];
    list.push({ date: g.worst.tradeDate, r: g.worst.r });
    out.set(g.proposal.recipeId, list);
  }
  return out;
}

const fmtR = (r: number) => `${r >= 0 ? "+" : ""}${r.toFixed(2)}R`;

export interface Milestones {
  /** The fewest ideas a champion's bench check reads (flow/selfReview.ts REVIEW_WINDOW). */
  reviewWindow: number;
  /** The fewest days those ideas come from (flow/reviewDays.ts REVIEW_DAYS). */
  reviewDays: number;
  /** How far below its best a benched champion must no longer be (flow/selfReview.ts KILL_DRAWDOWN_R). */
  killR: number;
  /** Forward graded ideas a challenger needs before the league weighs it (lab/league.ts forwardMin). */
  forwardMin: number;
  /** Ideas a recipe on probation trades at half size (flow/probation.ts). */
  probationIdeas: number;
}

/**
 * What the loop is waiting for: each champion's next check, the challengers closest to the league's
 * forward minimum, and each recipe on probation. A quiet week then still says what is being learned.
 */
export function waitingLines(input: {
  recipes: readonly Recipe[];
  graded: readonly GradedRow[];
  isBenched: (id: string) => boolean;
  probation: Readonly<Record<string, { startCount: number }>>;
  milestones: Milestones;
}): string[] {
  const { recipes, graded, isBenched, probation, milestones } = input;
  const filled = filledByRecipe(graded);
  const lines: string[] = [];
  for (const r of recipes.filter((x) => x.status === "champion")) {
    const rs = filled.get(r.id) ?? [];
    const days = byDay(rs);
    const recent = lastDays(days, milestones.reviewWindow, milestones.reviewDays);
    const window = (w: DayResults[]) =>
      `last ${ideasIn(w)} ideas over ${w.length} days average ${fmtR(dayAverage(w) as number)}`;
    if (isBenched(r.id)) {
      lines.push(
        recent
          ? `${r.name} (benched): its ${window(recent)}; it comes back once that is above zero and it is less than ${milestones.killR}R below its best. Its ideas are still graded in shadow.`
          : `${r.name} (benched): ${rs.length} graded ideas; it is still graded in shadow.`,
      );
    } else if (!recent) {
      lines.push(
        `${r.name}: ${Math.min(rs.length, milestones.reviewWindow)} of ${milestones.reviewWindow} graded ideas and ${Math.min(days.length, milestones.reviewDays)} of ${milestones.reviewDays} days before its first bench check.`,
      );
    } else {
      lines.push(`${r.name}: ${window(recent)} (benched if under zero).`);
    }
  }
  const challengers = recipes
    .filter((x) => x.status === "challenger")
    .map((r) => ({ r, n: (filled.get(r.id) ?? []).length }))
    .filter((c) => c.n < milestones.forwardMin)
    .sort((a, b) => b.n - a.n);
  const ready = recipes.filter(
    (x) => x.status === "challenger" && (filled.get(x.id) ?? []).length >= milestones.forwardMin,
  ).length;
  if (ready)
    lines.push(`${ready} challengers have ${milestones.forwardMin}+ graded ideas; the league weighs them.`);
  for (const c of challengers.slice(0, 3))
    lines.push(
      `${c.r.name} (challenger): ${c.n} of ${milestones.forwardMin} graded ideas before the league weighs it.`,
    );
  if (challengers.length > 3) lines.push(`${challengers.length - 3} more challengers are further back.`);
  for (const [id, p] of Object.entries(probation)) {
    const r = recipes.find((x) => x.id === id);
    if (!r) continue;
    const done = Math.max(0, (filled.get(id) ?? []).length - p.startCount);
    lines.push(
      `${r.name} (probation, half size): ${Math.min(done, milestones.probationIdeas)} of ${milestones.probationIdeas} ideas, taken in whole days over at least ${milestones.reviewDays}.`,
    );
  }
  return lines;
}

/** Most entries the weekly block lists; the rest are counted. */
export const WEEK_MAX = 10;

/**
 * The weekly WHAT THE DESK LEARNED block: the last seven days of the log, then what it is waiting for.
 * Bred challengers ("added" by the league) are counted, not listed, since they come every week.
 */
export function learnedLines(
  log: readonly LearningEntry[],
  today: string,
  waiting: readonly string[],
): string[] {
  const since = daysBefore(today, 7);
  const week = log.filter((e) => e.on > since && e.on <= today);
  const bred = week.filter((e) => e.kind === "league" && e.text.startsWith("added"));
  const calls = week.filter((e) => !bred.includes(e));
  const lines = ["WHAT THE DESK LEARNED (last 7 days, from its own graded ideas):"];
  if (calls.length === 0) lines.push("- No strategy changed this week.");
  for (const e of calls.slice(-WEEK_MAX)) lines.push(`- ${entryLine(e)}`);
  if (calls.length > WEEK_MAX)
    lines.push(`- ${calls.length - WEEK_MAX} earlier calls this week are on the lessons page.`);
  if (bred.length) lines.push(`- ${bred.length} new challengers bred to test against the champions.`);
  if (waiting.length) {
    lines.push("WAITING ON:");
    for (const w of waiting) lines.push(`- ${w}`);
  }
  return lines;
}
