import { UPGRADE_DAYS } from "../flow/cadence.ts";
import { tUpperTail } from "./paired.ts";
import type { Tier } from "./scoreboard.ts";
import type { CellStats } from "./scoreboardCells.ts";

/**
 * The allocation rule, in shadow only. For each strategy it works out the size multiplier it WOULD get,
 * as a multiple of the base size the Risk Desk uses today. Nothing reads the answer to size, veto, alert
 * or ticket anything: it is written to the ledger and the weekly report so the rule can be watched before
 * anyone lets it act.
 *
 * What the rule says (allocation.md):
 * - The default is 1.0, base size. Unproven or merely promising strategies stay at base: not shown to win,
 *   not shown to lose. Missing evidence, a failed run and an unscored strategy are all 1.0.
 * - It can only subtract until a strategy has earned more. A clear loser (tier reject in force, and the
 *   evidence rule below met) goes to 0.5 on the day the rule is first met, and to 0 only once the rule has
 *   held for UPGRADE_DAYS since that first day (the date is stored, so a tier that was reject long before
 *   the evidence rule was met does not skip the half-size step).
 * - Nothing goes above 1.0 unless the strategy is a champion-candidate in force AND this week's evidence
 *   still says champion-candidate (an up-step needs both) AND it has a forward paper record that clears
 *   every gate in SIZE.up. The steps are 1.0, then 1.25. The hard maximum of 1.5 is not built: it needs
 *   a second year to agree. Moves that reduce risk are never delayed: a tier falls at the next weekly
 *   review (lab/scoreboardRound.ts), and the champion check above is made on every run.
 * - When the paper account is halted after a drawdown, every multiplier is 1.0 (no trim, no step up).
 *
 * The evidence rule for a trim: at least SIZE.trim.minTrades graded trades over at least
 * SIZE.trim.minMonths months, a month-clustered one-sided t whose p (that the average is below zero) is at
 * most SIZE.trim.maxP, and BOTH halves of the record (older and newer, by date) below zero, so a bad stretch
 * that has already ended does not count.
 */
export const SIZE = {
  base: 1,
  /** Every multiplier the rule can give. */
  steps: [0, 0.5, 1, 1.25] as const,
  trim: { minTrades: 30, minMonths: 3, maxP: 0.05 },
  up: {
    /** Forward trades for step 1.0 from a champion-candidate and for step 1.25. */
    minTrades: 30,
    minTradesStep2: 60,
    minMonths: 6,
    maxDrawdownR: 12,
    minDsr: 0.95,
  },
} as const;

export interface SizeInput {
  /** The tier in force (it can rise at most once per 28 days and falls at the next weekly review), or null before the first scoring. */
  tier: Tier | null;
  /** This week's tier from the evidence alone, before the pacing. */
  freshTier: Tier | null;
  /** The first day the loser rule was met in a run of weeks it stayed met, or null (not a loser yet). */
  loserSince: string | null;
  today: string;
  forward: Pick<CellStats, "n" | "avgR" | "floor" | "t" | "months" | "maxDDR"> & {
    older: { n: number; avgR: number | null };
    newer: { n: number; avgR: number | null };
  };
  /** The deflated Sharpe ratio of the forward record with every try counted. */
  dsr: number | null;
  /** The league's hold-out replay of the strategy, where the league ran it. */
  replay: { trades: number; avgR: number | null } | null;
  /** The paper account is halted after a drawdown. */
  halted: boolean;
}

export interface SizeOutput {
  multiplier: number;
  /** True when the rule would cut the size below base. */
  trimmed: boolean;
  reason: string;
}

const days = (from: string, to: string) =>
  Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
const fmtR = (x: number | null) => (x === null ? "n/a" : `${x >= 0 ? "+" : ""}${x.toFixed(2)}R`);

/** Why a strategy is or is not a clear loser: null when it is one, else the reason it is not. */
export function loserGap(f: SizeInput["forward"]): string | null {
  const T = SIZE.trim;
  if (f.n < T.minTrades) return `only ${f.n} graded trades (needs ${T.minTrades})`;
  if (f.months < T.minMonths) return `only ${f.months} months of trades (needs ${T.minMonths})`;
  if (f.t === null) return "no t worked out";
  const pLoses = tUpperTail(-f.t, Math.max(1, f.months - 1));
  if (pLoses > T.maxP) return `not clearly below zero (p ${pLoses.toFixed(2)}, needs ${T.maxP} or less)`;
  if (!((f.older.avgR ?? 0) < 0 && (f.newer.avgR ?? 0) < 0))
    return "the older and newer halves do not both lose";
  return null;
}

/** Why a champion-candidate has not earned a step above base: null when it has earned `step`. */
function upGap(i: SizeInput, step: 1 | 1.25): string | null {
  const U = SIZE.up;
  const f = i.forward;
  const need = step === 1.25 ? U.minTradesStep2 : U.minTrades;
  if (f.n < need) return `${f.n} forward trades (needs ${need})`;
  if (f.months < U.minMonths) return `${f.months} months of forward trades (needs ${U.minMonths})`;
  if ((f.avgR ?? 0) <= 0) return "the forward average is not above zero";
  if ((f.floor ?? 0) <= 0) return "the cautious floor of the forward average is not above zero";
  if (f.maxDDR >= U.maxDrawdownR)
    return `the forward drawdown is ${f.maxDDR}R (needs under ${U.maxDrawdownR}R)`;
  if ((i.dsr ?? 0) < U.minDsr)
    return `the deflated Sharpe ratio is ${i.dsr === null ? "n/a" : i.dsr.toFixed(2)} (needs ${U.minDsr})`;
  if (!i.replay || (i.replay.avgR ?? 0) <= 0) return "the league's replay does not agree";
  return null;
}

export function wouldSize(i: SizeInput): SizeOutput {
  const base = (reason: string): SizeOutput => ({ multiplier: SIZE.base, trimmed: false, reason });
  if (i.halted) return base("the paper account is halted after a drawdown: every size stays at base");
  if (i.forward.n === 0 || i.tier === null) return base("unscored: no graded trades yet, so base size");
  if (i.tier === "reject") {
    const gap = loserGap(i.forward);
    if (gap) return base(`rejected on the score, but the loser rule is not met (${gap}): base size`);
    const second = i.loserSince !== null && days(i.loserSince, i.today) >= UPGRADE_DAYS;
    const loss = `${fmtR(i.forward.avgR)} a trade over ${i.forward.n}, both halves below zero`;
    return second
      ? {
          multiplier: 0,
          trimmed: true,
          reason: `clear loser, the loser rule met since ${i.loserSince} (${loss}): switch off`,
        }
      : { multiplier: 0.5, trimmed: true, reason: `clear loser (${loss}): half size` };
  }
  if (i.tier === "champion-candidate") {
    if (i.freshTier !== "champion-candidate")
      return base("champion-candidate in force, but this week's evidence no longer says so: base size");
    const gap2 = upGap(i, 1.25);
    if (gap2 === null)
      return {
        multiplier: 1.25,
        trimmed: false,
        reason: "champion-candidate with a forward record that clears every gate: 1.25",
      };
    const gap1 = upGap(i, 1);
    return base(
      gap1 === null
        ? `champion-candidate: base size until ${SIZE.up.minTradesStep2} forward trades (${gap2})`
        : `champion-candidate, but no step above base yet (${gap1})`,
    );
  }
  return base(
    i.tier === "promising" ? "promising, not proven: base size" : "not shown to win or lose: base size",
  );
}
