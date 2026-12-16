import type { Bar, GradeOrder, Outcome, OutcomeStatus, Side } from "../core/types.ts";

export interface GradePlan {
  side: Side;
  entryLow: number;
  entryHigh: number;
  stop: number;
  target1: number;
  target2: number;
  shares: number;
  /**
   * "open": enter at the open; the stop and targets move with it (see Genes.anchor). "pullback": a limit
   * at entryLow (= entryHigh), filled only if price comes back to it.
   */
  anchor?: "open" | "pullback" | undefined;
  /** "time" or "trail": no targets (see Genes.exit). */
  exit?: "targets" | "time" | "trail" | undefined;
  /** Multi-day holds: the stop moves to the entry once a session went this many R your way (Genes.breakEvenR). */
  breakEvenR?: number | undefined;
  /** Half size when it opens inside the entry range, past its near end (Genes.gapHalf). */
  gapHalf?: true | undefined;
}

/** The furthest a trade went for and against it, in R from the fill (see Outcome.mfeR). */
function excursions(
  side: "long" | "short",
  fill: number,
  risk: number,
  bars: readonly Bar[],
  stoppedAt: number | null,
): { mfeR: number | null; maeR: number | null } {
  if (risk <= 0 || bars.length === 0) return { mfeR: null, maeR: null };
  const dir = side === "long" ? 1 : -1;
  let fav = 0;
  let adv = 0;
  for (const b of bars) {
    fav = Math.max(fav, dir * ((side === "long" ? b.high : b.low) - fill));
    adv = Math.max(adv, dir * (fill - (side === "long" ? b.low : b.high)));
  }
  // Out at the stop: what happened after it was not lived through.
  if (stoppedAt !== null) adv = Math.min(adv, Math.max(0, dir * (fill - stoppedAt)));
  const r2 = (x: number) => Math.round((x / risk) * 100) / 100;
  return { mfeR: r2(fav), maeR: r2(adv) };
}

export interface Costs {
  slippageBps: number;
  commissionPerShare: number;
  /**
   * Yearly borrow fee on a short held overnight, in percent of the entry price, charged per calendar
   * day held (gradeHold). Day trades are flat by the close and pay none. Default 0: the lab charges
   * its own borrow through the commission instead.
   */
  borrowPctPerYear?: number;
  /**
   * The broker's minimum commission per order, in dollars (IBKR Pro tiered: about $0.35). A ticket is up
   * to two brackets, one per half, and each half pays an order in and an order out: up to four orders on
   * a filled trade. Missing or 0: no minimum, only the per-share commission.
   */
  commissionMinPerOrder?: number;
  /**
   * The broker's own commission per share, when `commissionPerShare` also carries other per-share fees
   * (the lab folds a short's borrow into it, lab.ts harshCosts). The per-order minimum is weighed against
   * this alone, so a borrow fee never waives it. Missing: `commissionPerShare` is all commission.
   */
  brokerCommissionPerShare?: number;
}

/** The orders a position of `shares` is split into: one per half (one bracket each), as the bridge sends. */
function orderSizes(shares: number): number[] {
  if (!(shares > 0)) return [];
  // Whole shares split down; a fractional quantity splits exactly.
  const half = Number.isInteger(shares) ? Math.floor(shares / 2) : shares / 2;
  return [half, shares - half].filter((q) => q > 0);
}

/** Commission on a filled trade of `shares`, in dollars: each order in and out pays at least the minimum. */
export function commissionDollars(shares: number, costs: Costs): number {
  const min = costs.commissionMinPerOrder ?? 0;
  const rate = brokerRate(costs);
  return orderSizes(shares).reduce((t, q) => t + 2 * Math.max(min, q * rate), 0);
}

/** The per-share commission the per-order minimum is weighed against: the broker's own, no borrow. */
const brokerRate = (costs: Costs) => costs.brokerCommissionPerShare ?? costs.commissionPerShare;

/**
 * What the per-order minimum adds on top of the broker's per-share commission, in dollars. Borrow folded
 * into `commissionPerShare` is paid on top, as before, and never counts toward the minimum.
 */
export function minimumTopUp(shares: number, costs: Costs): number {
  if (!(costs.commissionMinPerOrder && shares > 0)) return 0;
  return Math.max(0, commissionDollars(shares, costs) - 2 * brokerRate(costs) * shares);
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
 *
 * A pullback plan (anchor "pullback") is a limit order instead: it fills at the limit if price trades
 * back to it, at the open if the session opens past it in the trade's favour, and not at all (expired) if
 * the session opens through the stop. A plan with exit "time" or "trail" has no targets.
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
  const pullback = plan.anchor === "pullback";
  const noTargets = plan.exit === "time" || plan.exit === "trail";
  // An open-anchored plan was drawn from yesterday's close: every level moves by the gap to the open.
  const shift = anchored ? bar.open - plan.entryLow : 0;
  const level = { stop: plan.stop + shift, target1: plan.target1 + shift, target2: plan.target2 + shift };
  const near = anchored
    ? bar.open
    : pullback
      ? plan.entryLow
      : plan.side === "long"
        ? plan.entryLow
        : plan.entryHigh;
  const far = anchored
    ? bar.open
    : pullback
      ? plan.entryLow
      : plan.side === "long"
        ? plan.entryHigh
        : plan.entryLow;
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

  const slip = costs.slippageBps / 10_000;
  let gappedIn: boolean;
  let fill: number;
  if (pullback) {
    // A resting limit: price has to come back to it. Opening through the stop cancels it.
    if (risk <= 0 || !reachedAgainst(near)) return none("no_fill");
    if (past(bar.open, level.stop) <= 0) return none("expired");
    gappedIn = past(bar.open, near) < 0;
    fill = gappedIn ? bar.open * (1 + dir * slip) : near;
  } else {
    if (risk <= 0 || !reached(near)) return none("no_fill");
    if (past(bar.open, far) > 0) return none("expired");
    gappedIn = anchored || past(bar.open, near) > 0;
    fill = (gappedIn ? bar.open : near) * (1 + dir * slip);
  }
  const stopExit = level.stop * (1 - dir * slip);
  const closeExit = bar.close * (1 - dir * slip);
  const hitStop = reachedAgainst(level.stop);
  // Targets are resting limit orders: touching one is not a fill, price has to trade through it.
  // A pullback filled at its limit: the daily bar can't say whether the high came before the fill, so
  // the worst case credits no target (the move may have happened before price came back to the limit).
  const targetsBeforeFill = pullback && !gappedIn && order === "worst";
  const through = (level: number) =>
    !noTargets && !targetsBeforeFill && (plan.side === "long" ? bar.high > level : bar.low < level);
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
  const size = plan.gapHalf && gappedIn && !anchored && !pullback ? 0.5 : 1;
  // The per-order minimum, on the shares actually traded; in R against the whole planned position.
  const topUp = minimumTopUp(size * plan.shares, costs);
  const topUpPerShare = plan.shares > 0 ? topUp / plan.shares : 0;
  return {
    proposalId,
    order,
    tradeDate: bar.date,
    status,
    fill: round4(fill),
    exit: round4(exit),
    r: Math.round(((size * perShare - topUpPerShare) / risk) * 1000) / 1000 || 0, // never -0
    pnl: Math.round((size * pnl - topUp) * 100) / 100 || 0, // never -0
    ...excursions(plan.side, fill, risk, [bar], status === "stop" ? rest : null),
  };
}

const round4 = (x: number) => Math.round(x * 10_000) / 10_000;

/**
 * Plays a multi-day hold (Genes.holdDays) against the sessions from the entry day on. Entry is graded as
 * in gradeDay. Each later session first checks the open: a gap through the stop exits there (worse than
 * the stop), a gap through a target fills there. Then the session's range, in `order` as in gradeDay.
 * Whatever is left exits at the close of the last session. One session (or a hold of 1) is gradeDay.
 *
 * `bars` must start with the entry session; the caller waits until all `holdDays` sessions are in.
 */
export function gradeHold(
  proposalId: string,
  plan: GradePlan,
  bars: readonly Bar[],
  costs: Costs,
  order: GradeOrder = "worst",
  holdDays = 1,
): Outcome {
  const first0 = bars[0] as Bar;
  const days = bars.slice(0, Math.max(1, holdDays));
  if (days.length <= 1) return gradeDay(proposalId, plan, first0, costs, order);
  const entry = gradeDay(proposalId, plan, first0, costs, order);
  if (entry.fill === null) return entry;

  const dir = plan.side === "long" ? 1 : -1;
  const anchored = plan.anchor === "open";
  const noTargets = plan.exit === "time" || plan.exit === "trail";
  const shift = anchored ? first0.open - plan.entryLow : 0;
  const level = { stop: plan.stop + shift, target1: plan.target1 + shift, target2: plan.target2 + shift };
  const far = anchored
    ? first0.open
    : plan.anchor === "pullback"
      ? plan.entryLow
      : plan.side === "long"
        ? plan.entryHigh
        : plan.entryLow;
  const risk = Math.abs(far - level.stop);
  const slip = costs.slippageBps / 10_000;
  const fill = entry.fill;
  const past = (price: number, lvl: number) => dir * (price - lvl);

  let firstExit: number | null = null; // the half that targets target 1
  let restExit: number | null = null;
  let exitDate = first0.date;
  let stopped = false;
  const held: Bar[] = [];
  const last = days.length - 1;
  for (let k = 0; k < days.length && restExit === null; k++) {
    const bar = days[k] as Bar;
    exitDate = bar.date;
    held.push(bar);
    const reachedAgainst = plan.side === "long" ? bar.low <= level.stop : bar.high >= level.stop;
    const through = (lvl: number) => !noTargets && (plan.side === "long" ? bar.high > lvl : bar.low < lvl);
    if (k > 0) {
      // Overnight gaps: the stop and the targets are only good from the open on.
      if (past(bar.open, level.stop) <= 0) {
        const out = bar.open * (1 - dir * slip);
        firstExit ??= out;
        restExit = out;
        stopped = true;
        break;
      }
      if (!noTargets && firstExit === null && past(bar.open, level.target1) > 0) firstExit = bar.open;
      if (!noTargets && past(bar.open, level.target2) > 0) {
        firstExit ??= bar.open;
        restExit = bar.open;
        break;
      }
    }
    const stopExit = level.stop * (1 - dir * slip);
    const hitT1 = through(level.target1);
    const hitT2 = through(level.target2);
    // On the entry day the order question is the same as gradeDay's; after it, worst takes the stop
    // first and best takes the targets first.
    if (order === "worst" && reachedAgainst) {
      firstExit ??= stopExit;
      restExit = stopExit;
      stopped = true;
      break;
    }
    if (hitT1 && firstExit === null) firstExit = level.target1;
    if (hitT2) {
      restExit = level.target2;
      break;
    }
    if (order === "best" && reachedAgainst && past(bar.close, level.stop) <= 0) {
      firstExit ??= stopExit;
      restExit = stopExit;
      stopped = true;
      break;
    }
    if (k === last) {
      const closeExit = bar.close * (1 - dir * slip);
      firstExit ??= closeExit;
      restExit = closeExit;
    } else {
      if (plan.exit === "trail") {
        // The stop follows the best close by the planned risk, never back.
        const trailed = bar.close - dir * risk;
        if (past(trailed, level.stop) > 0) level.stop = trailed;
      }
      // A break-even stop: once a session went far enough your way, the stop moves to the entry.
      const best = plan.side === "long" ? bar.high : bar.low;
      if (plan.breakEvenR && past(best, fill) >= plan.breakEvenR * risk && past(fill, level.stop) > 0)
        level.stop = fill;
    }
  }
  const a = firstExit as number;
  const b = restExit as number;
  const status: OutcomeStatus = noTargets
    ? stopped
      ? "stop"
      : "close"
    : b === level.target2
      ? "target2"
      : a === level.target1
        ? "target1"
        : stopped
          ? "stop"
          : "close";
  const exit = (a + b) / 2;
  // A short held overnight pays to borrow the shares, by the calendar day.
  const daysHeld = Math.round((Date.parse(exitDate) - Date.parse(first0.date)) / 86_400_000);
  const borrow =
    plan.side === "short" ? (fill * (costs.borrowPctPerYear ?? 0) * Math.max(0, daysHeld)) / 100 / 365 : 0;
  const perShare = dir * (exit - fill) - 2 * costs.commissionPerShare - borrow;
  const half = Number.isInteger(plan.shares) ? Math.floor(plan.shares / 2) : plan.shares / 2;
  const pnl =
    half * (dir * (a - fill)) +
    (plan.shares - half) * (dir * (b - fill)) -
    (2 * costs.commissionPerShare + borrow) * plan.shares;
  // Half size on a gapper (Genes.gapHalf): it opened inside the entry range, past its near end, on the
  // entry day. An open past the far end skips the trade instead.
  const nearEntry = plan.side === "long" ? plan.entryLow : plan.entryHigh;
  const gapped = !anchored && plan.anchor !== "pullback" && past(first0.open, nearEntry) > 0;
  const size = plan.gapHalf && gapped ? 0.5 : 1;
  const topUp = minimumTopUp(size * plan.shares, costs);
  const topUpPerShare = plan.shares > 0 ? topUp / plan.shares : 0;
  return {
    proposalId,
    order,
    tradeDate: exitDate,
    status,
    fill: round4(fill),
    exit: round4(exit),
    r: risk > 0 ? Math.round(((size * perShare - topUpPerShare) / risk) * 1000) / 1000 || 0 : 0, // never -0
    pnl: Math.round((size * pnl - topUp) * 100) / 100 || 0, // never -0
    ...excursions(plan.side, fill, risk, held, stopped ? b : null),
  };
}
