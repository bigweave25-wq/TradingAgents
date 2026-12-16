import type { Ledger } from "../core/db.ts";
import type { DeskConfig } from "../core/types.ts";
import { markUpgrade, nextUpgrade, upgradeDue } from "../flow/cadence.ts";
import { moodWords } from "../risk/mood.ts";
import { clusteredT, tCritical } from "./paired.ts";

/**
 * The mood gate, proven only. A champion is held back in one market mood (its ideas graded in shadow,
 * never alerted, with the reason shown) only when the lab proves it loses there. The mood's own trades are
 * split by month into an earlier and a later half that share no trade and no month:
 * - discovery: the earlier half alone, GATE.minHalfTrades+ trades over GATE.minHalfMonths+ months,
 *   averages below zero with a month-clustered t (lab/paired.ts clusteredT: trades in one mood bunch up by
 *   day and by episode, so a month counts once) past Student's t at GATE.alpha split across the moods
 *   searched for this champion (a Bonferroni bar), and never weaker than GATE.maxT;
 * - confirmation: the later half alone, with the same minimums, past Student's t at GATE.alpha;
 * - and the champion's own forward ideas in that mood (live universe, graded, shadow ones included) don't
 *   contradict it: with GATE.minForward+ of them averaging zero or better, nothing is held back.
 * One bad week is one month cluster, so it can't hold a champion back. Anything short of all three is
 * noise, and the champion trades as usual. desk.json "moodGate": { "enabled": false } turns it off. The gate
 * is a rule change, so a new verdict takes effect at most once a month (flow/cadence.ts); the weekly report
 * says when a pending one would start.
 */
export const GATE = {
  minHalfTrades: 15,
  minHalfMonths: 4,
  alpha: 0.05,
  maxT: -2,
  minForward: 15,
} as const;

export interface GateTrade {
  date: string;
  r: number;
  mood: string;
}

/** One half of a mood's trades: its size, months, average and month-clustered t, and the t it needed. */
export interface GateHalf {
  n: number;
  months: number;
  avgR: number | null;
  t: number | null;
  /** The t at or below which this half counts as losing (negative), or null when it is too small to test. */
  needT: number | null;
}

export interface GateCell {
  mood: string;
  n: number;
  avgR: number;
  /** The discovery half (the mood's earlier months) and the confirmation half (its later months). */
  earlier: GateHalf;
  later: GateHalf;
  /** The champion's forward graded ideas in this mood. */
  forward: { n: number; avgR: number | null };
  /** Proven to lose here: held back. */
  holds: boolean;
}

const r2 = (x: number) => Math.round(x * 100) / 100;
const month = (date: string) => date.slice(0, 7);
const avgOf = (rs: readonly number[]) => (rs.length ? rs.reduce((a, b) => a + b, 0) / rs.length : null);

/** A mood's trades split by month: the earliest months holding about half of them, and the rest. */
export function splitByMonth(ts: readonly GateTrade[]): [GateTrade[], GateTrade[]] {
  const months = [...new Set(ts.map((t) => month(t.date)))].sort();
  if (months.length < 2) return [[...ts], []];
  let count = 0;
  let cut = months[months.length - 1] as string;
  for (const m of months.slice(0, -1)) {
    count += ts.filter((t) => month(t.date) === m).length;
    if (count >= ts.length / 2) {
      cut = months[months.indexOf(m) + 1] as string;
      break;
    }
  }
  return [ts.filter((t) => month(t.date) < cut), ts.filter((t) => month(t.date) >= cut)];
}

function half(ts: readonly GateTrade[], alpha: number): GateHalf {
  const rs = ts.map((t) => t.r);
  const c = clusteredT(ts.map((t) => ({ value: t.r, cluster: month(t.date) })));
  const months = c?.clusters ?? 0;
  const enough = ts.length >= GATE.minHalfTrades && months >= GATE.minHalfMonths;
  return {
    n: ts.length,
    months,
    avgR: avgOf(rs),
    t: c?.t ?? null,
    needT: enough ? Math.min(GATE.maxT, -tCritical(alpha, months - 1)) : null,
  };
}

const loses = (h: GateHalf) =>
  h.needT !== null && h.avgR !== null && h.avgR < 0 && h.t !== null && h.t <= h.needT;

/**
 * Each mood's verdict for one recipe's replayed trades, with its forward graded ideas (by mood) as the
 * live check. Unknown moods are never gated.
 */
export function gateCells(trades: readonly GateTrade[], forward: readonly GateTrade[] = []): GateCell[] {
  const byMood = new Map<string, GateTrade[]>();
  for (const t of trades) if (t.mood !== "unknown") byMood.set(t.mood, [...(byMood.get(t.mood) ?? []), t]);
  const halves = new Map([...byMood].map(([mood, ts]) => [mood, splitByMonth(ts)] as const));
  // The moods searched: every one with enough trades and months in both halves to be tested at all.
  const big = (ts: readonly GateTrade[]) =>
    ts.length >= GATE.minHalfTrades && new Set(ts.map((t) => month(t.date))).size >= GATE.minHalfMonths;
  const searched = Math.max(1, [...halves.values()].filter(([a, b]) => big(a) && big(b)).length);
  return [...byMood].map(([mood, ts]) => {
    const [early, late] = halves.get(mood) as [GateTrade[], GateTrade[]];
    const earlier = half(early, GATE.alpha / searched);
    const later = half(late, GATE.alpha);
    const fwd = forward.filter((t) => t.mood === mood).map((t) => t.r);
    const fwdAvg = avgOf(fwd);
    const contradicted = fwd.length >= GATE.minForward && (fwdAvg ?? 0) >= 0;
    const r = (h: GateHalf): GateHalf => ({
      ...h,
      avgR: h.avgR === null ? null : r2(h.avgR),
      t: h.t === null ? null : r2(h.t),
    });
    return {
      mood,
      n: ts.length,
      avgR: r2(avgOf(ts.map((t) => t.r)) ?? 0),
      earlier: r(earlier),
      later: r(later),
      forward: { n: fwd.length, avgR: fwdAvg === null ? null : r2(fwdAvg) },
      holds: loses(earlier) && loses(later) && !contradicted,
    };
  });
}

/** "an uptrend, calm market", "a downtrend, wild market". */
const aMarket = (mood: string) => {
  const words = moodWords(mood);
  return `${/^[aeiou]/.test(words) ? "an" : "a"} ${words} market`;
};

const halfWords = (h: GateHalf) =>
  `${h.avgR?.toFixed(2)}R over ${h.n} trades in ${h.months} months, t ${h.t?.toFixed(1)}`;

export function gateReason(name: string, c: GateCell): string {
  const fwd = c.forward.n ? `; forward ${c.forward.avgR?.toFixed(2)}R over ${c.forward.n}` : "";
  return `held back in ${aMarket(c.mood)}: the lab shows ${name} losing there in both halves (earlier ${halfWords(c.earlier)}; later ${halfWords(c.later)}${fwd}). Graded in shadow, never alerted`;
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
 * report's lines: what is held back now, and any change waiting for its date. `proposed` is null when the
 * lab could not work the evidence out this week (no SPY prices, or no trend dial set): then nothing
 * changes, neither the holds in force nor the monthly clock, and the report says so.
 */
export function updateGate(
  ledger: Ledger,
  proposed: GateBook | null,
  today: string,
  names: ReadonlyMap<string, string> = new Map(),
): string[] {
  const lines: string[] = [];
  if (proposed) ledger.setState(PROPOSED, JSON.stringify({ at: today, book: proposed }));
  else
    lines.push(
      "MOOD GATE: not re-checked this week (no SPY prices for the lab's market moods); the holds in force stay as they are.",
    );
  const active = read(ledger, ACTIVE);
  const same = !proposed || JSON.stringify(sorted(active)) === JSON.stringify(sorted(proposed));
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
      : `MOOD GATE: nothing held back (a champion needs to lose in a mood in both its earlier and later months, ${GATE.minHalfTrades}+ trades over ${GATE.minHalfMonths}+ months each, past a month-clustered t test, with no forward record there that says otherwise).`,
  );
  return lines;
}

function sorted(b: GateBook): [string, string[]][] {
  return Object.entries(b)
    .map(([id, m]) => [id, Object.keys(m).sort()] as [string, string[]])
    .filter(([, m]) => m.length > 0)
    .sort(([a], [c]) => a.localeCompare(c));
}
