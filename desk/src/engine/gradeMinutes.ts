import type { Outcome, OutcomeStatus } from "../core/types.ts";
import { type Costs, type GradePlan, minimumTopUp } from "./grade.ts";

/** One minute of trading. `t` is the minute's start, as an ISO instant. */
export interface MinuteBar {
  t: string;
  open: number;
  high: number;
  low: number;
  close: number;
}

/**
 * Grades a day trade minute by minute, from the opening bell to the out-by time: the order things
 * happened in is known, so the stop-first guess the daily grader has to make shrinks to one minute.
 * Within a minute that reached both the stop and a target it still assumes the stop came first.
 * Same entry rules (range, open-anchored, pullback limit), slippage and half-and-half exits as
 * engine/grade.ts; "time" and "trail" plans have no targets.
 */
export function gradeMinutes(
  proposalId: string,
  plan: GradePlan,
  minutes: readonly MinuteBar[],
  outBy: Date,
  costs: Costs,
): Outcome | null {
  return settleMinutes(proposalId, plan, minutes, outBy, costs)?.outcome ?? null;
}

/** A trade graded on the minutes so far, and whether it is over before `outBy`. */
export interface MinuteSettle {
  outcome: Outcome;
  /**
   * True when nothing more can happen before `outBy`: the whole position is out (a stop, or the rest at
   * target 2, after target 1 or not), or the entry can never fill (it expired at the open, or the plan
   * has no risk). False while a position or a working entry order is still on.
   */
  finished: boolean;
}

/** gradeMinutes, saying also whether the trade is over (flow/today.ts reads it during the session). */
export function settleMinutes(
  proposalId: string,
  plan: GradePlan,
  minutes: readonly MinuteBar[],
  outBy: Date,
  costs: Costs,
): MinuteSettle | null {
  const day = minutes.filter((m) => new Date(m.t).getTime() < outBy.getTime());
  const first = day[0];
  if (!first) return null;
  const tradeDate = first.t.slice(0, 10);
  const dir = plan.side === "long" ? 1 : -1;
  const anchored = plan.anchor === "open";
  const pullback = plan.anchor === "pullback";
  const noTargets = plan.exit === "time" || plan.exit === "trail";
  const shift = anchored ? first.open - plan.entryLow : 0;
  const stop = plan.stop + shift;
  const target1 = plan.target1 + shift;
  const target2 = plan.target2 + shift;
  const near = anchored
    ? first.open
    : pullback
      ? plan.entryLow
      : plan.side === "long"
        ? plan.entryLow
        : plan.entryHigh;
  const far = anchored
    ? first.open
    : pullback
      ? plan.entryLow
      : plan.side === "long"
        ? plan.entryHigh
        : plan.entryLow;
  const risk = Math.abs(far - stop);
  const none = (status: OutcomeStatus): Outcome => ({
    proposalId,
    order: "worst",
    tradeDate,
    status,
    fill: null,
    exit: null,
    r: 0,
    pnl: 0,
  });
  const past = (price: number, level: number) => dir * (price - level);
  const reached = (m: MinuteBar, level: number) => (plan.side === "long" ? m.high >= level : m.low <= level);
  const against = (m: MinuteBar, level: number) => (plan.side === "long" ? m.low <= level : m.high >= level);
  // A target is a resting limit order: touching it is not enough, price has to trade through it.
  const through = (m: MinuteBar, level: number) =>
    !noTargets && (plan.side === "long" ? m.high > level : m.low < level);

  if (risk <= 0) return { outcome: none("no_fill"), finished: true };
  // A pullback is a resting limit: opening through its stop cancels it. A range entry expires past its far end.
  if (pullback ? past(first.open, stop) <= 0 : past(first.open, far) > 0)
    return { outcome: none("expired"), finished: true };

  const slip = costs.slippageBps / 10_000;
  let fill: number | null = null;
  let firstExit: number | null = null; // the first half
  let restExit: number | null = null; // the rest
  let status: OutcomeStatus = "close";
  let outAll = false; // the whole position is out
  for (let i = 0; i < day.length; i++) {
    const m = day[i] as MinuteBar;
    // Filled at a pullback limit this minute: the minute's favourable extreme may have come first.
    let limitFillNow = false;
    if (fill === null) {
      if (pullback) {
        if (past(m.open, near) < 0) fill = m.open * (1 + dir * slip);
        else if (against(m, near)) {
          fill = near;
          limitFillNow = true;
        } else continue;
      } else if (i === 0 && (anchored || past(m.open, near) > 0)) fill = m.open * (1 + dir * slip);
      else if (reached(m, near)) fill = near * (1 + dir * slip);
      else continue;
    }
    if (against(m, stop)) {
      // A stop is a trigger, not a price: a minute that opens past it fills at that open.
      const trigger = dir * (m.open - stop) < 0 ? m.open : stop;
      const out = trigger * (1 - dir * slip);
      if (firstExit === null) {
        firstExit = out;
        status = "stop";
      }
      restExit = out;
      outAll = true;
      break;
    }
    if (limitFillNow) continue;
    if (firstExit === null && through(m, target1)) {
      firstExit = target1;
      status = "target1";
    }
    if (firstExit !== null && through(m, target2)) {
      restExit = target2;
      status = "target2";
      outAll = true;
      break;
    }
  }
  // Not filled yet: the entry order keeps working until the out-by time.
  if (fill === null) return { outcome: none("no_fill"), finished: false };
  const last = day[day.length - 1] as MinuteBar;
  const closeOut = last.close * (1 - dir * slip);
  const a = firstExit ?? closeOut;
  const b = restExit ?? closeOut;
  const exit = (a + b) / 2;
  // Whole shares split down; a fractional crypto quantity splits exactly.
  const half = Number.isInteger(plan.shares) ? Math.floor(plan.shares / 2) : plan.shares / 2;
  const pnl =
    half * (dir * (a - fill)) +
    (plan.shares - half) * (dir * (b - fill)) -
    2 * costs.commissionPerShare * plan.shares;
  const topUp = minimumTopUp(plan.shares, costs);
  const perShare =
    dir * (exit - fill) - 2 * costs.commissionPerShare - (plan.shares > 0 ? topUp / plan.shares : 0);
  return {
    outcome: {
      proposalId,
      order: "worst",
      tradeDate,
      status,
      fill: round4(fill),
      exit: round4(exit),
      // `|| 0`: a short out at its fill price is a flat 0, never -0.
      r: Math.round((perShare / risk) * 1000) / 1000 || 0,
      pnl: Math.round((pnl - topUp) * 100) / 100 || 0,
    },
    finished: outAll,
  };
}

const round4 = (x: number) => Math.round(x * 10_000) / 10_000;
