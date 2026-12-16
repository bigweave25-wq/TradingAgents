import { SEATS, SPECIALISTS, type Specialist } from "../agents/seats.ts";
import type { GradedRow, Ledger, StoredMood } from "../core/db.ts";
import type { Recipe } from "../core/types.ts";
import { MOOD, MOOD_LABELS, moodWords } from "../risk/mood.ts";
import { markUpgrade, nextUpgrade, upgradeDue } from "./cadence.ts";
import { type VoteScore, voteRecord, voteRecordLine, voteWeight, WEIGHT } from "./debate.ts";

/**
 * Scorecards: every desk member's record, and vote weights that know the market's mood.
 *
 * A seat's weight in a mood starts from its overall weight (flow/debate.ts). Its edge in the mood (how much
 * better the ideas it voted take did than the ones it voted pass, there) is shrunk toward its overall edge
 * by n / (n + SCORECARD.moodShrink), where n is the effective size of that difference: 4 * takes * passes /
 * (takes + passes), so one lonely pass can't decide it. Then it becomes a weight the same way the overall
 * edge does. Under SCORECARD.moodMin effective votes, or under SCORECARD.sideMin takes or passes, the mood
 * uses the overall weight. The same floor and cap as ever (WEIGHT.min to WEIGHT.max) apply. The weights in
 * use change at most once a month (flow/cadence.ts); the weekly report shows the fresh numbers beside the
 * ones in force.
 */
export const SCORECARD = { moodMin: 10, sideMin: 5, moodShrink: 30 } as const;

type Weights = Partial<Record<Specialist, number>>;

export interface WeightBook {
  at: string;
  overall: Weights;
  /** Mood label to each seat's weight in it. */
  moods: Record<string, Weights>;
}

/** The effective number of votes behind a take-minus-pass difference: 4 * takes * passes / (takes + passes). */
export const effectiveVotes = (s: Pick<VoteScore, "take" | "pass">) =>
  s.take.n + s.pass.n === 0 ? 0 : (4 * s.take.n * s.pass.n) / (s.take.n + s.pass.n);

/** A seat's weight in one mood: its mood edge shrunk toward its overall edge, then made a weight as usual. */
export function blendWeight(overall: VoteScore, cell: VoteScore | null | undefined): number {
  const w0 = voteWeight(overall);
  if (!cell || cell.edge === null || overall.edge === null) return w0;
  if (cell.take.n < SCORECARD.sideMin || cell.pass.n < SCORECARD.sideMin) return w0;
  const n = effectiveVotes(cell);
  if (n < SCORECARD.moodMin) return w0;
  const edge = overall.edge + (n / (n + SCORECARD.moodShrink)) * (cell.edge - overall.edge);
  const n0 = overall.take.n + overall.pass.n;
  const w = 1 + edge * (n0 / (n0 + WEIGHT.shrink));
  return Math.max(WEIGHT.min, Math.min(WEIGHT.max, Math.round(w * 100) / 100));
}

/** Each seat's voting record split by the mood each idea was made in. */
export function moodVoteRecord(
  ledger: Ledger,
  graded: readonly GradedRow[],
  moods: ReadonlyMap<string, StoredMood>,
): Map<string, VoteScore[]> {
  const out = new Map<string, VoteScore[]>();
  for (const label of MOOD_LABELS) {
    const inMood = graded.filter((g) => moods.get(g.proposal.id)?.label === label);
    if (inMood.length) out.set(label, voteRecord(ledger, inMood));
  }
  return out;
}

/** The weights as the records stand now (not necessarily in force: see weightsFor). */
export function liveWeightBook(ledger: Ledger, today: string, graded = ledger.graded()): WeightBook {
  const overall = voteRecord(ledger, graded);
  const byMood = moodVoteRecord(ledger, graded, ledger.moods());
  const moods: Record<string, Weights> = {};
  for (const [label, record] of byMood) {
    const w: Weights = {};
    for (const s of overall) {
      const b = blendWeight(
        s,
        record.find((x) => x.seat === s.seat),
      );
      if (b !== voteWeight(s)) w[s.seat] = b;
    }
    if (Object.keys(w).length) moods[label] = w;
  }
  return { at: today, overall: Object.fromEntries(overall.map((s) => [s.seat, voteWeight(s)])), moods };
}

/** The weights for one mood from a book: the mood's own where it has one, else the overall weight. */
export function weightsIn(book: WeightBook, mood: string | null | undefined): Weights {
  const out: Weights = {};
  for (const seat of SPECIALISTS) {
    const w = (mood ? book.moods[mood]?.[seat] : undefined) ?? book.overall[seat];
    if (w !== undefined) out[seat] = w;
  }
  return out;
}

const ADOPTED = "scorecards:weights";
const CADENCE = "vote-weights";

export function adoptedBook(ledger: Ledger): WeightBook | null {
  try {
    return JSON.parse(ledger.getState(ADOPTED) ?? "null") as WeightBook | null;
  } catch {
    return null;
  }
}

/**
 * The vote weights in force for today's mood: the book adopted at the last monthly upgrade, or, before the
 * first one, the records as they stand.
 */
export function weightsFor(ledger: Ledger, mood: string | null | undefined): Weights {
  const book = adoptedBook(ledger) ?? liveWeightBook(ledger, "");
  return weightsIn(book, mood);
}

/** The weekly step: adopt the fresh weights when the month is up. Returns the report's line. */
export function adoptWeightsIfDue(ledger: Ledger, today: string, graded = ledger.graded()): string {
  const fresh = liveWeightBook(ledger, today, graded);
  const held = adoptedBook(ledger);
  const same =
    held !== null &&
    JSON.stringify([held.overall, held.moods]) === JSON.stringify([fresh.overall, fresh.moods]);
  if (same) return `Vote weights in force since ${held.at}; the records give the same weights now.`;
  if (upgradeDue(ledger, CADENCE, today)) {
    ledger.setState(ADOPTED, JSON.stringify(fresh));
    markUpgrade(ledger, CADENCE, today);
    return "Vote weights updated today (the monthly upgrade).";
  }
  return `Vote weights in force since ${held?.at ?? "the start"}; the fresh ones would take over on ${nextUpgrade(ledger, CADENCE, today)}.`;
}

const fmtR = (x: number | null) => (x === null ? "n/a" : `${x >= 0 ? "+" : ""}${x.toFixed(2)}R`);
const avg = (xs: readonly number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
const filled = (rows: readonly GradedRow[]) => rows.filter((g) => g.worst.fill !== null);
const won = (rs: readonly number[]) =>
  rs.length ? `won ${Math.round((rs.filter((r) => r > 0).length / rs.length) * 100)}%` : "";

/** One "n, average, win rate" phrase, or "too few" under the minimum. */
function record(rs: readonly number[], min: number = MOOD.minCell): string {
  if (rs.length < min) return `${rs.length} graded (too few to judge; needs ${min})`;
  return `${fmtR(avg(rs))} over ${rs.length}, ${won(rs)}`;
}

/** Graded, filled ideas a member flagged, from its verdicts (by, and a reason test). */
function flagged(
  ledger: Ledger,
  byId: ReadonlyMap<string, GradedRow>,
  by: string,
  test: (reason: string, kind: string) => boolean,
): number[] {
  const seen = new Set<string>();
  const out: number[] = [];
  for (const v of ledger.verdictsBy(by)) {
    if (seen.has(v.proposalId) || !test(v.reason, v.kind)) continue;
    const g = byId.get(v.proposalId);
    if (!g || g.worst.fill === null) continue;
    seen.add(v.proposalId);
    out.push(g.worst.r);
  }
  return out;
}

/**
 * The weekly SCORECARDS block: one line for every desk member. Specialists by their votes (with their
 * weight now and in the moods where it differs), Ivan by whether his objections came before losers, Rico's
 * and Mo's strategies by their graded ideas, Hank by the ideas his trend dial turned down, and Helm, the
 * Captain, by the champions it benched and held back (graded in shadow meanwhile). Forward results only.
 */
export function scorecardLines(ledger: Ledger, recipes: readonly Recipe[], today: string): string[] {
  const graded = ledger.graded();
  const byId = new Map(graded.map((g) => [g.proposal.id, g]));
  const book = liveWeightBook(ledger, today, graded);
  const inForce = adoptedBook(ledger);
  const lines = ["SCORECARDS (forward graded ideas only; weights change at most once a month):"];
  for (const s of voteRecord(ledger, graded)) {
    const w = book.overall[s.seat] ?? 1;
    const moodish = Object.entries(book.moods)
      .flatMap(([m, ws]) => (ws[s.seat] === undefined ? [] : [`${moodWords(m)} ${ws[s.seat]?.toFixed(2)}`]))
      .join("; ");
    const used = inForce?.overall[s.seat];
    lines.push(
      `- ${voteRecordLine(s)} Weight ${w.toFixed(2)}${used !== undefined && used !== w ? ` (in force ${used.toFixed(2)})` : ""}${moodish ? `; by mood: ${moodish}` : ""}.`,
    );
  }
  // Ivan: did the alerts he objected to (caution or veto) do worse than the ones he let through?
  const objected = flagged(ledger, byId, "ivan", (r) => r.startsWith("caution:") || r.startsWith("veto:"));
  const cleared = flagged(ledger, byId, "ivan", (r) => r.startsWith("ok:"));
  const ivanTitle = SEATS.ivan.title;
  if (objected.length + cleared.length === 0)
    lines.push(`- ${ivanTitle}: no graded alerts with his verdict yet.`);
  else {
    const loseShare = (rs: number[]) => (rs.length ? rs.filter((r) => r <= 0).length / rs.length : null);
    const enough = objected.length >= MOOD.minCell && cleared.length >= MOOD.minCell;
    const lo = loseShare(objected);
    const lc = loseShare(cleared);
    const verdict = !enough
      ? "too few to say yet"
      : (avg(objected) ?? 0) < (avg(cleared) ?? 0) && (lo ?? 0) > (lc ?? 0)
        ? "his objections came before more losers"
        : "his objections did not pick out the losers";
    lines.push(
      `- ${ivanTitle}: objected to ${objected.length} graded alerts (${fmtR(avg(objected))}, ${lo === null ? "" : `${Math.round(lo * 100)}% lost`}), cleared ${cleared.length} (${fmtR(avg(cleared))}${lc === null ? "" : `, ${Math.round(lc * 100)}% lost`}): ${verdict}.`,
    );
  }
  // The code strategies, by owner: Rico's recipes, then Mo's moonshots.
  for (const r of recipes.filter((x) => x.status !== "retired" && x.agent === "rico")) {
    const rs = filled(graded.filter((g) => g.proposal.recipeId === r.id)).map((g) => g.worst.r);
    if (rs.length === 0 && r.status !== "champion") continue;
    lines.push(`- Rico's ${r.name} (${r.status}): ${record(rs)}.`);
  }
  const mo = filled(graded.filter((g) => g.proposal.agent === "mo")).map((g) => g.worst.r);
  if (mo.length) lines.push(`- Mo's moonshots: ${record(mo)}.`);
  // Hank: the ideas his trend dial turned down. Below zero means the vetoes kept the desk out of losers.
  const hank = flagged(ledger, byId, "hank", (_r, kind) => kind === "veto");
  lines.push(
    `- Hank, the trend dial: turned down ${hank.length} graded ideas${hank.length ? ` (${record(hank)}; below zero means the vetoes kept you out of losers)` : ""}.`,
  );
  // Helm, the Captain: benches and mood holds are its calls; their ideas were still graded in shadow.
  const benched = flagged(ledger, byId, "desk", (r) => r.startsWith("champion benched"));
  const held = flagged(ledger, byId, "desk", (r) => r.startsWith("held back in a"));
  lines.push(
    `- Helm, the Captain: benched champions' ideas ${benched.length ? record(benched) : "none graded"}; held back by the mood gate ${held.length ? record(held) : "none graded"} (below zero means the call saved money). Its run-health warnings are about the desk, not trades, so they are not scored.`,
  );
  return lines;
}
