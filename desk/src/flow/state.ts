import { bucketOf } from "../core/buckets.ts";
import { nextTradingDay } from "../core/calendar.ts";
import { newYorkNow, weekStart } from "../core/clock.ts";
import type { Ledger } from "../core/db.ts";
import type { DeskConfig } from "../core/types.ts";
import { estimatedEarnings, loadCatalysts } from "../data/catalysts.ts";
import { earningsBlackout } from "../data/earnings.ts";
import { econDay } from "../data/econ.ts";
import { type PastTrade, protectionsOn } from "../risk/protections.ts";
import type { DeskState } from "../risk/riskDesk.ts";
import { onProbation } from "./probation.ts";
import { watchPingsOn } from "./watchList.ts";

/**
 * The paper account and today's limits, read from the ledger. Only alerted ideas count toward the
 * account: vetoed and shadow ideas are graded too, but nobody would have traded them. Every bucket's
 * alerts count toward the account and its daily and weekly stops; moonshots and intraday ideas each
 * have their own alert budget (intradayBudget), apart from the morning plans' `risk.maxAlertsPerDay`.
 */
/** Intraday ideas a day when `intraday.maxAlertsPerDay` is not set. */
export const DEFAULT_INTRADAY_ALERTS = 2;

/** The intraday ideas' own daily alert budget (pre-market and in-session together). */
export function intradayBudget(config: Pick<DeskConfig, "intraday">): number {
  return config.intraday?.maxAlertsPerDay ?? DEFAULT_INTRADAY_ALERTS;
}

/**
 * The state the morning plans are ruled with: intraday ideas out today (the pre-market run's) hold none
 * of the morning's alerts (deskState leaves them out) and none of its open day-trade places. Intraday
 * ideas still count every open day trade, the morning's included, against `risk.maxOpenDayTrades`.
 */
export function morningState(state: DeskState): DeskState {
  const open = state.openDayTrades;
  if (!open) return state;
  return { ...state, openDayTrades: new Set([...open].filter((id) => bucketOf(id) !== "intraday")) };
}
/** A council pick carries its hold in its id ("council-h3"); everything else is a day trade. */
const councilHold = (recipeId: string) => Number(/^council-h(\d+)$/.exec(recipeId)?.[1] ?? 1);

/** The hold sessions after `basedOn`: the last one a position from that plan is still on. */
function lastSession(basedOn: string, holdDays: number): string {
  let d = basedOn;
  for (let i = 0; i < holdDays; i++) d = nextTradingDay(d);
  return d;
}

/**
 * `hold` gives a recipe's hold in sessions (flow/review.ts holdsOf); without it only council picks are
 * known to hold overnight.
 */
export function deskState(
  ledger: Ledger,
  config: DeskConfig,
  session: string,
  now = new Date(),
  hold: (recipeId: string) => number = councilHold,
): DeskState {
  const today = newYorkNow(now).date;
  const monday = weekStart(today);
  const alerted = ledger.graded({ alertedOnly: true });

  let equity = config.account.size;
  let peakEquity = equity;
  let pnlToday = 0;
  let pnlThisWeek = 0;
  let lossesToday = 0;
  const stoppedToday = new Set<string>();
  // Protections watch the stock account's alerts only; crypto and futures keep their own record.
  const past: PastTrade[] = alerted.map((g) => ({
    symbol: g.proposal.symbol,
    tradeDate: g.worst.tradeDate,
    status: g.worst.status,
    pnl: g.worst.pnl,
    filled: g.worst.fill !== null,
  }));
  const guard = protectionsOn(past, today, config.protections);
  for (const g of alerted) {
    equity += g.worst.pnl;
    peakEquity = Math.max(peakEquity, equity);
    if (g.worst.tradeDate === today) {
      pnlToday += g.worst.pnl;
      if (g.worst.pnl < 0) lossesToday++;
      if (g.worst.status === "stop") stoppedToday.add(g.proposal.symbol);
    }
    if (g.worst.tradeDate >= monday) pnlThisWeek += g.worst.pnl;
  }

  const alertsThisSession = ledger.alertsFor(session);

  // Positions still on from earlier sessions' multi-day ideas, and the cash they and today's alerts tie
  // up. Valued at the far end of the entry range, the price they were sized on.
  const value = (p: { side: string; entryLow: number; entryHigh: number }, shares: number) =>
    shares * (p.side === "long" ? p.entryHigh : p.entryLow);
  let openTrades = 0;
  let capitalInUse = 0;
  if (session) {
    const tradeDay = nextTradingDay(session);
    for (const p of ledger.ungraded()) {
      if (p.status !== "alerted" || p.basedOn >= session) continue;
      const days = hold(p.recipeId);
      if (days <= 1 || lastSession(p.basedOn, days) < tradeDay) continue;
      openTrades++;
      capitalInUse += value(p, p.shares);
    }
    for (const a of alertsThisSession) {
      const p = ledger.proposal(a.proposalId);
      if (p) capitalInUse += value(p, a.shares);
    }
  }
  // Moonshots have their own small daily budget; they don't spend the normal one. Intraday ideas
  // (pre-market and in-session) have their own too, so the pre-market run can't use up the morning's.
  const moonshots = alertsThisSession.filter((a) => bucketOf(a.proposalId) === "moonshot").length;
  const intraday = alertsThisSession.filter((a) => bucketOf(a.proposalId) === "intraday").length;
  // Day trades alerted today, morning plans and intraday ideas: open until they finish (flow/today.ts).
  const openDayTrades = new Set<string>();
  for (const a of alertsThisSession) {
    const bucket = bucketOf(a.proposalId);
    if (bucket !== "core" && bucket !== "intraday") continue;
    const p = ledger.proposal(a.proposalId);
    if (p && hold(p.recipeId) <= 1) openDayTrades.add(a.proposalId);
  }
  const symbolsToday = new Set<string>();
  let longsToday = 0;
  for (const a of alertsThisSession) {
    const symbol = a.proposalId.split(":")[1];
    if (symbol) symbolsToday.add(symbol);
    if (ledger.proposal(a.proposalId)?.side === "long") longsToday++;
  }

  return {
    equity: Math.round(equity * 100) / 100,
    peakEquity: Math.round(peakEquity * 100) / 100,
    pnlToday,
    pnlThisWeek,
    lossesToday,
    // Watch-list pings (flow/stockChecks.ts) spend the same daily budget as the morning's alerts.
    alertsToday: alertsThisSession.length - moonshots - intraday + watchPingsOn(ledger, today),
    moonshotsToday: moonshots,
    intradayAlertsToday: intraday,
    longsToday,
    openDayTrades,
    openTrades,
    capitalInUse: Math.round(capitalInUse * 100) / 100,
    symbolsToday,
    stoppedToday,
    coolingOff: guard.coolingOff,
    pause: guard.pause,
    earnings: withEstimates(earningsBlackout(ledger, session, now), session, today),
    econ: econDay(session, config),
    probation: onProbation(ledger),
    killSwitch: ledger.getState("kill_switch") === "on",
    halted: ledger.getState("halted") === "on",
  };
}

/**
 * Why nothing may go to the phone right now, or null: the kill switch, or the drawdown halt. Both stay
 * until "resume". While either is on, no held alert, no retry and no watch-list ping is sent.
 */
export function phoneStop(ledger: Ledger): string | null {
  if (ledger.getState("kill_switch") === "on") return "the kill switch is on";
  if (ledger.getState("halted") === "on") return "the desk is halted after a drawdown";
  return null;
}

/** The calendar's blackout, plus SEC-estimated report dates for stocks the calendar doesn't cover. */
function withEstimates(known: Map<string, string>, session: string, today: string): Map<string, string> {
  if (!session) return known;
  const tradeDay = nextTradingDay(session);
  for (const [symbol, why] of estimatedEarnings(loadCatalysts(today), session, tradeDay, known))
    known.set(symbol, why);
  return known;
}
