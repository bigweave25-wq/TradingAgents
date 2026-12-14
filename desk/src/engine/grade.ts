import type { Bar, GradeOrder, Outcome, OutcomeStatus, Side } from "../core/types.ts";

export interface GradePlan {
  side: Side;
  entryLow: number;
  entryHigh: number;
  stop: number;
  target1: number;
  target2: number;
  shares: number;
  /** "open": enter at the open; the stop and targets move with it (see Genes.anchor). */
  anchor?: "open" | undefined;
}

export interface Costs {
  slippageBps: number;
  commissionPerShare: number;
}

/**
 * Plays a day trade alert against the session's daily bar. The journal, the replay and the backtest all
 * grade with this one function, so their numbers are comparable.
 *
 * - The entry is a stop order at the near end of the entry range. If the stock opens inside the range it
 *   fills at the open; if it opens past the far end, the alert has expired.
 * - Half the position exits at target 1 and the rest at target 2. Whatever is left exits at the stop, or
 *   at the close (the out-by time; a daily bar cannot see 1:45 PM, so the close stands in for it).
 * - A daily bar does not show whether the high or the low came first. `worst` takes the stop whenever
 *   the bar reached it; `best` takes the targets first and the stop only when it must have come after
 *   the fill. The truth lies between the two.
 * - Slippage is charged on the fill and on stop and close exits; targets are limit orders.
 *
 * R is measured against the planned risk: from the far end of the entry range to the stop.
 */
export function gradeDay(
  proposalId: string,
  plan: GradePlan,
  bar: Bar,
  costs: Costs,
  order: GradeOrder = "worst",
): Outcome {
  const dir = plan.side === "long" ? 1 : -1;
  const anchored = plan.anchor === "open";
  // An open-anchored plan was drawn from yesterday's close: every level moves by the gap to the open.
  const shift = anchored ? bar.open - plan.entryLow : 0;
  const level = { stop: plan.stop + shift, target1: plan.target1 + shift, target2: plan.target2 + shift };
  const near = anchored ? bar.open : plan.side === "long" ? plan.entryLow : plan.entryHigh;
  const far = anchored ? bar.open : plan.side === "long" ? plan.entryHigh : plan.entryLow;
  const risk = Math.abs(far - level.stop);
  const none = (status: OutcomeStatus): Outcome => ({
    proposalId,
    order,
    tradeDate: bar.date,
    status,
    fill: null,
    exit: null,
    r: 0,
    pnl: 0,
  });

  // How far past a level price is, in the trade's favour.
  const past = (price: number, level: number) => dir * (price - level);
  const reached = (level: number) => (plan.side === "long" ? bar.high >= level : bar.low <= level);
  const reachedAgainst = (level: number) => (plan.side === "long" ? bar.low <= level : bar.high >= level);

  if (risk <= 0 || !reached(near)) return none("no_fill");
  if (past(bar.open, far) > 0) return none("expired");

  const slip = costs.slippageBps / 10_000;
  const gappedIn = anchored || past(bar.open, near) > 0;
  const fill = (gappedIn ? bar.open : near) * (1 + dir * slip);
  const stopExit = level.stop * (1 - dir * slip);
  const closeExit = bar.close * (1 - dir * slip);
  const hitStop = reachedAgainst(level.stop);
  // Targets are resting limit orders: touching one is not a fill, price has to trade through it.
  const through = (level: number) => (plan.side === "long" ? bar.high > level : bar.low < level);
  const hitT1 = through(level.target1);
  const hitT2 = through(level.target2);
  const closedPastStop = past(bar.close, level.stop) <= 0;

  let status: OutcomeStatus;
  let first: number; // exit of the first half
  let rest: number; // exit of the second half
  if (order === "worst") {
    if (hitStop) [status, first, rest] = ["stop", stopExit, stopExit];
    else if (hitT2) [status, first, rest] = ["target2", level.target1, level.target2];
    else if (hitT1) [status, first, rest] = ["target1", level.target1, closeExit];
    else [status, first, rest] = ["close", closeExit, closeExit];
  } else if (hitT1) {
    status = hitT2 ? "target2" : "target1";
    first = level.target1;
    rest = hitT2 ? level.target2 : closedPastStop ? stopExit : closeExit;
  } else if (hitStop && (gappedIn || closedPastStop)) {
    [status, first, rest] = ["stop", stopExit, stopExit];
  } else {
    [status, first, rest] = ["close", closeExit, closeExit];
  }

  const exit = (first + rest) / 2;
  const perShare = dir * (exit - fill) - 2 * costs.commissionPerShare;
  // Whole shares split down; a fractional crypto quantity splits exactly.
  const half = Number.isInteger(plan.shares) ? Math.floor(plan.shares / 2) : plan.shares / 2;
  const pnl =
    half * (dir * (first - fill)) +
    (plan.shares - half) * (dir * (rest - fill)) -
    2 * costs.commissionPerShare * plan.shares;
  return {
    proposalId,
    order,
    tradeDate: bar.date,
    status,
    fill: round4(fill),
    exit: round4(exit),
    r: Math.round((perShare / risk) * 1000) / 1000,
    pnl: Math.round(pnl * 100) / 100,
  };
}

const round4 = (x: number) => Math.round(x * 10_000) / 10_000;
