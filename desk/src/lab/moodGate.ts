import type { Ledger } from "../core/db.ts";
import type { DeskConfig } from "../core/types.ts";
import { markUpgrade, nextUpgrade, upgradeDue } from "../flow/cadence.ts";
import { moodWords } from "../risk/mood.ts";

/**
 * The mood gate, proven only. A champion is held back in one market mood (its ideas graded in shadow,
 * never alerted, with the reason shown) only when the lab proves it loses there:
 * - at least GATE.minTrades graded trades in that mood,
 * - an average below zero with a one-sided t of GATE.maxT or lower,
 * - and the same on the out-of-sample half: the recipe's trades are split at the middle date, and the later
 *   half, in that mood, must also average below zero with t at or below GATE.maxT (over GATE.minOosTrades+).
 * Anything short of that is noise, and the champion trades as usual. desk.json "moodGate": { "enabled":
 * false } turns it off. The gate is a rule change, so a new verdict takes effect at most once a month
 * (flow/cadence.ts); the weekly report says when a pending one would start.
 */
export const GATE = { minTrades: 30, maxT: -2, minOosTrades: 15 } as const;

export interface GateTrade {
  date: string;
  r: number;
  mood: string;
}

export interface GateCell {
  mood: string;
  n: number;
  avgR: number;
  t: number | null;
  oos: { n: number; avgR: number | null; t: number | null };
  /** Proven to lose here: held back. */
  holds: boolean;
}

/** One-sample t of the mean against zero, or null with under two values or no spread. */
export function tStat(rs: readonly number[]): number | null {
  const n = rs.length;
  if (n < 2) return null;
  const m = rs.reduce((a, b) => a + b, 0) / n;
  const v = rs.reduce((s, r) => s + (r - m) ** 2, 0) / (n - 1);
  return v > 0 ? m / Math.sqrt(v / n) : null;
}

const r2 = (x: number) => Math.round(x * 100) / 100;

/** Each mood's verdict for one recipe's graded trades. Unknown moods are never gated. */
export function gateCells(trades: readonly GateTrade[]): GateCell[] {
  const dates = trades.map((t) => t.date).sort();
  const mid = dates[Math.floor(dates.length / 2)] ?? "";
  const byMood = new Map<string, GateTrade[]>();
  for (const t of trades) if (t.mood !== "unknown") byMood.set(t.mood, [...(byMood.get(t.mood) ?? []), t]);
  return [...byMood].map(([mood, ts]) => {
    const rs = ts.map((t) => t.r);
    const later = ts.filter((t) => t.date >= mid).map((t) => t.r);
    const avgR = rs.reduce((a, b) => a + b, 0) / rs.length;
    const oosAvg = later.length ? later.reduce((a, b) => a + b, 0) / later.length : null;
    const t = tStat(rs);
    const oosT = tStat(later);
    const holds =
      rs.length >= GATE.minTrades &&
      avgR < 0 &&
      t !== null &&
      t <= GATE.maxT &&
      later.length >= GATE.minOosTrades &&
      oosAvg !== null &&
      oosAvg < 0 &&
      oosT !== null &&
      oosT <= GATE.maxT;
    return {
      mood,
      n: rs.length,
      avgR: r2(avgR),
      t: t === null ? null : r2(t),
      oos: { n: later.length, avgR: oosAvg === null ? null : r2(oosAvg), t: oosT === null ? null : r2(oosT) },
      holds,
    };
  });
}

/** "an uptrend, calm market", "a downtrend, wild market". */
const aMarket = (mood: string) => {
  const words = moodWords(mood);
  return `${/^[aeiou]/.test(words) ? "an" : "a"} ${words} market`;
};

export function gateReason(name: string, c: GateCell): string {
  return `held back in ${aMarket(c.mood)}: the lab shows ${name} losing there (${c.avgR.toFixed(2)}R a trade over ${c.n} trades, t ${c.t?.toFixed(1)}; the later half ${c.oos.avgR?.toFixed(2)}R over ${c.oos.n}, t ${c.oos.t?.toFixed(1)}). Graded in shadow, never alerted`;
}

/** Recipe id to mood label to the reason it is held back. */
export type GateBook = Record<string, Record<string, string>>;

const PROPOSED = "moodgate:proposed";
const ACTIVE = "moodgate:active";
const CADENCE = "mood-gate";

function read(ledger: Ledger, key: string): GateBook {
  try {
    return (JSON.parse(ledger.getState(key) ?? "null") as { book: GateBook } | null)?.book ?? {};
  } catch {
    return {};
  }
}

/** Off only when desk.json says "moodGate": { "enabled": false }. */
export const gateOn = (config: Pick<DeskConfig, "moodGate">) => config.moodGate?.enabled !== false;

/** Why a champion is held back in this mood today, or null (it trades as usual). */
export function heldBack(
  ledger: Ledger,
  config: Pick<DeskConfig, "moodGate">,
  recipeId: string,
  mood: string | null | undefined,
): string | null {
  if (!gateOn(config) || !mood || mood === "unknown") return null;
  return read(ledger, ACTIVE)[recipeId]?.[mood] ?? null;
}

/**
 * Saves this week's verdicts and puts them in force when the monthly cadence allows. Returns the weekly
 * report's lines: what is held back now, and any change waiting for its date.
 */
export function updateGate(
  ledger: Ledger,
  proposed: GateBook,
  today: string,
  names: ReadonlyMap<string, string> = new Map(),
): string[] {
  ledger.setState(PROPOSED, JSON.stringify({ at: today, book: proposed }));
  const active = read(ledger, ACTIVE);
  const same = JSON.stringify(sorted(active)) === JSON.stringify(sorted(proposed));
  const lines: string[] = [];
  if (!same) {
    if (upgradeDue(ledger, CADENCE, today)) {
      ledger.setState(ACTIVE, JSON.stringify({ at: today, book: proposed }));
      markUpgrade(ledger, CADENCE, today);
      lines.push("MOOD GATE: updated today (the monthly upgrade).");
    } else
      lines.push(
        `MOOD GATE: a change is waiting; it would take effect on ${nextUpgrade(ledger, CADENCE, today)}.`,
      );
  }
  const now = read(ledger, ACTIVE);
  const held = Object.entries(now).flatMap(([id, moods]) =>
    Object.keys(moods).map((m) => `${names.get(id) ?? id} in ${aMarket(m)}`),
  );
  lines.push(
    held.length
      ? `MOOD GATE: held back now: ${held.join("; ")}.`
      : `MOOD GATE: nothing held back (a champion needs ${GATE.minTrades}+ trades in a mood, losing with t <= ${GATE.maxT}, and the same in its later half).`,
  );
  return lines;
}

function sorted(b: GateBook): [string, string[]][] {
  return Object.entries(b)
    .map(([id, m]) => [id, Object.keys(m).sort()] as [string, string[]])
    .filter(([, m]) => m.length > 0)
    .sort(([a], [c]) => a.localeCompare(c));
}
