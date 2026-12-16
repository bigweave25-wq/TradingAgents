// The top pick: the one morning-list idea with the highest trade score, for a same-day hold (in near the
// open, out by the out-by time). It is chosen from ideas that already passed every check, so it never
// adds risk or a trade the desk wouldn't otherwise take; it only puts the best of them first. Its own
// record is kept so it reads "unproven" until enough top picks have been graded. Paper only.
import { type Bucket, bucketOf } from "../core/buckets.ts";
import type { Ledger } from "../core/db.ts";
import type { Alert, Proposal } from "../core/types.ts";
import { MIN_GRADED } from "./record.ts";

/** State key: a JSON map of session date to the top pick's proposal id. */
export const TOP_KEY = "top_picks";

/** Only same-day stock ideas can be the top pick: not moonshots, crypto or futures stand-ins. */
const ELIGIBLE: readonly Bucket[] = ["core", "intraday"];

export const isEligible = (proposalId: string) => ELIGIBLE.includes(bucketOf(proposalId));

/** Reward to risk at the middle of the entry range, to break ties. */
const rewardToRisk = (p: Pick<Proposal, "entryLow" | "entryHigh" | "stop" | "target1">) => {
  const mid = (p.entryLow + p.entryHigh) / 2;
  const risk = Math.abs(mid - p.stop);
  return risk > 0 ? Math.abs(p.target1 - mid) / risk : 0;
};

/** True when `a` ranks above `b`, comparing in order; a full tie keeps the earlier alert. */
const beats = (a: readonly number[], b: readonly number[]): boolean => {
  for (let i = 0; i < a.length; i++) if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0);
  return false;
};

/**
 * The alert with the highest trade score (plus any edges) among the eligible ones; ties go to the stronger setup, then
 * the better reward to risk. Null when no alert is eligible.
 */
export function pickTop<P extends Proposal>(
  alerts: readonly Alert[],
  proposalOf: (id: string) => P | null,
  scoreOf: (p: P) => number,
  /** Extra points from the idea's edges (flow/edges.ts): small float, fresh news, volume, sector. */
  boostOf: (p: P) => number = () => 0,
): Alert | null {
  let best: { alert: Alert; key: [number, number, number] } | null = null;
  for (const alert of alerts) {
    if (!isEligible(alert.proposalId)) continue;
    const p = proposalOf(alert.proposalId);
    if (!p) continue;
    const key: [number, number, number] = [scoreOf(p) + boostOf(p), p.score, rewardToRisk(p)];
    if (!best || beats(key, best.key)) best = { alert, key };
  }
  return best?.alert ?? null;
}

/** Every top pick so far, by session date. */
export function topPicks(ledger: Ledger): Record<string, string> {
  try {
    const raw = ledger.getState(TOP_KEY);
    const map = raw ? (JSON.parse(raw) as Record<string, string>) : {};
    return map && typeof map === "object" ? map : {};
  } catch {
    return {};
  }
}

/** Records the day's top pick. One per session: a later call for the same day keeps the first. */
export function saveTopPick(ledger: Ledger, date: string, proposalId: string): void {
  const map = topPicks(ledger);
  if (map[date]) return;
  map[date] = proposalId;
  // A year of picks is plenty for the record.
  const kept = Object.fromEntries(Object.entries(map).sort().slice(-366));
  ledger.setState(TOP_KEY, JSON.stringify(kept));
}

/** The day's top pick, if one was chosen. */
export const topPickOn = (ledger: Ledger, date: string): string | null => topPicks(ledger)[date] ?? null;

export interface TopRecord {
  /** Top picks graded so far (filled or not). */
  graded: number;
  /** Graded top picks that filled. */
  filled: number;
  wins: number;
  /** Average R of the filled ones, or null. */
  avgR: number | null;
}

/** How past top picks did, on the desk's cautious grade (the worse order within each day). */
export function topRecord(ledger: Ledger): TopRecord {
  const ids = new Set(Object.values(topPicks(ledger)));
  const rows = ledger.graded({ alertedOnly: true }).filter((g) => ids.has(g.proposal.id));
  const filled = rows.filter((g) => g.worst.fill !== null);
  const rs = filled.map((g) => g.worst.r);
  return {
    graded: rows.length,
    filled: filled.length,
    wins: rs.filter((r) => r > 0).length,
    avgR: rs.length ? Math.round((rs.reduce((a, b) => a + b, 0) / rs.length) * 100) / 100 : null,
  };
}

/** One line on the top pick's own record, always saying "unproven" until it has enough graded trades. */
export function topRecordLine(rec: TopRecord): string {
  if (rec.filled === 0) return "Unproven: no top pick has been graded yet.";
  const r = rec.avgR === null ? "" : `, average ${rec.avgR >= 0 ? "+" : ""}${rec.avgR.toFixed(2)}R`;
  const base = `${rec.filled} graded top pick${rec.filled === 1 ? "" : "s"}, ${rec.wins} won${r}`;
  return rec.filled < MIN_GRADED ? `Unproven: ${base} (needs ${MIN_GRADED} to count).` : `Record: ${base}.`;
}

const usd = (x: number) => `$${x.toFixed(2)}`;

/** The top pick's lines for the top of the morning list. */
export function topPickLines(p: Proposal, score: number, outBy: string, rec: TopRecord): string[] {
  const long = p.side === "long";
  return [
    `⭐ TOP PICK TODAY: ${long ? "BUY" : "SELL SHORT"} ${p.symbol}`,
    `Entry ${usd(p.entryLow)} to ${usd(p.entryHigh)} · target ${usd(p.target1)} (then ${usd(p.target2)}) · stop ${usd(p.stop)}`,
    // The score is a preview: the one kept after the desk's vote, which its alert shows, can differ.
    `Same-day hold: in near the open, out by ${outBy}. Highest trade score this morning: ${score.toFixed(1)}/10 before the desk's vote (its alert has the final score).`,
    topRecordLine(rec),
  ];
}
