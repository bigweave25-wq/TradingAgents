import { SEATS, SPECIALISTS, type Specialist } from "../agents/seats.ts";
import type { Vote } from "../agents/team.ts";
import type { GradedRow, Ledger } from "../core/db.ts";

/**
 * The desk debate's record. Every vote is kept with its idea, and once the idea is graded the code scores
 * each specialist: how the ideas it voted to take did against the ones it voted to pass. That score goes
 * back into its next debate, so an agent that keeps voting wrong is told so with numbers.
 */

const KEY = "debate:votes";
/** Ideas kept in the record; older ones fall off. */
const KEEP = 500;

export function allVotes(ledger: Ledger): Record<string, Vote[]> {
  try {
    return JSON.parse(ledger.getState(KEY) ?? "{}") as Record<string, Vote[]>;
  } catch {
    return {};
  }
}

export function saveVotes(ledger: Ledger, votes: readonly Vote[]): void {
  if (votes.length === 0) return;
  const all = allVotes(ledger);
  for (const v of votes)
    all[v.proposalId] = [...(all[v.proposalId] ?? []).filter((x) => x.seat !== v.seat), v];
  const ids = Object.keys(all);
  for (const id of ids.slice(0, Math.max(0, ids.length - KEEP))) delete all[id];
  ledger.setState(KEY, JSON.stringify(all));
}

export type DebateWindow = "pre-market" | "open" | "afternoon" | "after-close";

/**
 * The times a debate is worth its cost, in New York market time: the morning list (before 9:30), the
 * first batch after the open (to noon), the afternoon, and the after-close swing alerts.
 */
export function debateWindow(now = new Date()): { day: string; window: DebateWindow } {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/New_York",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(now);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "00";
  const minutes = Number(get("hour")) * 60 + Number(get("minute"));
  const window: DebateWindow =
    minutes < 9 * 60 + 30
      ? "pre-market"
      : minutes < 12 * 60
        ? "open"
        : minutes < 16 * 60
          ? "afternoon"
          : "after-close";
  return { day: `${get("year")}-${get("month")}-${get("day")}`, window };
}

/**
 * May the desk hold a debate now? One per window a day (so early pre-market ideas can't use up the day),
 * and no more than `perDay` in all. Counts it when it may.
 */
export function takeDebateSlot(ledger: Ledger, perDay: number, now = new Date()): boolean {
  const { day, window } = debateWindow(now);
  const key = `debate:count:${day}`;
  const windowKey = `debate:window:${day}:${window}`;
  const n = Number(ledger.getState(key) ?? "0");
  if (n >= perDay || ledger.getState(windowKey)) return false;
  ledger.setState(key, String(n + 1));
  ledger.setState(windowKey, "1");
  return true;
}

export interface VoteScore {
  seat: Specialist;
  take: { n: number; avgR: number | null };
  pass: { n: number; avgR: number | null };
  /** How much better its takes did than its passes, in R; null until it has both. */
  edge: number | null;
}

const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);

/** Each specialist's voting record on graded, filled ideas (worst case). */
export function voteRecord(ledger: Ledger, graded: readonly GradedRow[] = ledger.graded()): VoteScore[] {
  const r = new Map(graded.filter((g) => g.worst.fill !== null).map((g) => [g.proposal.id, g.worst.r]));
  const votes = Object.values(allVotes(ledger)).flat();
  return SPECIALISTS.map((seat) => {
    const mine = votes.filter((v) => v.seat === seat && r.has(v.proposalId));
    const take = mine.filter((v) => v.vote === "take").map((v) => r.get(v.proposalId) as number);
    const pass = mine.filter((v) => v.vote === "pass").map((v) => r.get(v.proposalId) as number);
    const t = mean(take);
    const p = mean(pass);
    return {
      seat,
      take: { n: take.length, avgR: t },
      pass: { n: pass.length, avgR: p },
      edge: t !== null && p !== null ? t - p : null,
    };
  });
}

const fmt = (x: number | null) => (x === null ? "n/a" : `${x >= 0 ? "+" : ""}${x.toFixed(2)}R`);

/** One line per specialist, for its brief, the weekly message and the Chief's memo. */
export function voteRecordLine(s: VoteScore): string {
  if (s.take.n + s.pass.n === 0) return `${SEATS[s.seat].title}: no graded votes yet.`;
  return `${SEATS[s.seat].title}: ideas it voted take ${fmt(s.take.avgR)} (${s.take.n}), pass ${fmt(s.pass.avgR)} (${s.pass.n})${s.edge === null ? "" : `; its votes were worth ${fmt(s.edge)} a trade`}.`;
}
