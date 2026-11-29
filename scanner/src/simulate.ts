import type { Bar, Outcome, Settings, Side } from "./types.ts";

export interface TradePlan {
  side: Side;
  entry: number;
  stop: number;
  target: number;
  shares: number;
}

/**
 * Plays a day trade plan against one session's daily bar. The journal and the backtest both use this,
 * so they grade alerts the same way.
 *
 * A daily bar does not say in which order the high and low came, so the rules lean pessimistic:
 * - The entry is a stop order: filled when price reaches it, or at the open if the open is already past it.
 * - If the open is already beyond the target, the trade is skipped.
 * - Once filled, if the bar also reached the stop, the stop is taken as hit, even when the target was
 *   reached too.
 * - Otherwise the target is hit if reached, and if neither, the position is closed at the close.
 * Slippage is charged on the entry and on stop and close exits; the target is a limit order.
 * `order: "best"` grades the same bar as if every ambiguous move went the trade's way, for an upper bound.
 */
export function simulateDay(
  plan: TradePlan,
  bar: Bar,
  s: Settings,
  order: "worst" | "best" = "worst",
): Outcome {
  const base = { tradeDate: bar.date, fill: null, exit: null, r: 0, pnl: 0 };
  const dir = plan.side === "long" ? 1 : -1;
  const slip = s.slippageBps / 10_000;
  const risk = Math.abs(plan.entry - plan.stop);

  // Distance past a level in the trade's favour: positive means beyond it.
  const past = (price: number, level: number) => dir * (price - level);

  const reachedEntry = plan.side === "long" ? bar.high >= plan.entry : bar.low <= plan.entry;
  if (!reachedEntry || risk <= 0) return { ...base, status: "no_fill" };
  if (past(bar.open, plan.target) >= 0) return { ...base, status: "gap_skip" };

  const gappedIn = past(bar.open, plan.entry) > 0;
  const rawFill = gappedIn ? bar.open : plan.entry;
  const fill = rawFill * (1 + dir * slip);

  const reachedStop = plan.side === "long" ? bar.low <= plan.stop : bar.high >= plan.stop;
  const reachedTarget = plan.side === "long" ? bar.high >= plan.target : bar.low <= plan.target;
  const closedPastStop = past(bar.close, plan.stop) <= 0;
  // "best": when the bar allows it, the target came first, or the stop level was touched before the
  // entry filled (possible only when the entry was not filled at the open). It brackets "worst".
  const stopped =
    order === "worst" ? reachedStop : !reachedTarget && reachedStop && (gappedIn || closedPastStop);

  let status: Outcome["status"];
  let exit: number;
  if (order === "best" && reachedTarget) {
    status = "target";
    exit = plan.target;
  } else if (stopped) {
    status = "stop";
    exit = plan.stop * (1 - dir * slip);
  } else if (reachedTarget) {
    status = "target";
    exit = plan.target;
  } else {
    status = "close";
    exit = bar.close * (1 - dir * slip);
  }

  const perShare = dir * (exit - fill) - 2 * s.commissionPerShare;
  return {
    tradeDate: bar.date,
    status,
    fill: round4(fill),
    exit: round4(exit),
    r: Math.round((perShare / risk) * 1000) / 1000,
    pnl: Math.round(perShare * plan.shares * 100) / 100,
  };
}

const round4 = (x: number) => Math.round(x * 10_000) / 10_000;
