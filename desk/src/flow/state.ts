import { QUANT_HOLD_DAYS, QUANT_RECIPE } from "../agents/quinn.ts";
import { bucketOf } from "../core/buckets.ts";
import { nextTradingDay } from "../core/calendar.ts";
import { newYorkNow, weekStart } from "../core/clock.ts";
import type { Ledger, SafetySource } from "../core/db.ts";
import type { DeskConfig } from "../core/types.ts";
import { estimatedEarnings, loadCatalysts } from "../data/catalysts.ts";
import { earningsBlackout } from "../data/earnings.ts";
import { econDay } from "../data/econ.ts";
import { type PastTrade, protectionsOn } from "../risk/protections.ts";
import { DEFAULT_MAX_OPEN_DAY_TRADES, type DeskState, deskStop } from "../risk/riskDesk.ts";
import { onProbation } from "./probation.ts";
import { watchPingsOn } from "./watchList.ts";

/**
 * The paper account and today's limits, read from the ledger. Only alerted ideas count toward the
 * account: vetoed and shadow ideas are graded too, but nobody would have traded them. Every bucket's
 * alerts count toward the account and its daily and weekly stops; moonshots have their own alert budget.
 * Morning plans, intraday ideas and watch-list pings share `risk.maxAlertsPerDay`; intraday ideas may use
 * at most their share of it (intradayBudget), so the pre-market run never spends the morning's places.
 */
/** Intraday ideas a day when `intraday.maxAlertsPerDay` is not set: their share of `risk.maxAlertsPerDay`. */
export const DEFAULT_INTRADAY_ALERTS = 2;

/**
 * The intraday ideas' share of the daily alert budget (pre-market and in-session together). A share, not
 * a budget of their own: the morning plans and intraday ideas together never pass `risk.maxAlertsPerDay`.
 */
export function intradayBudget(config: Pick<DeskConfig, "intraday" | "risk">): number {
  return Math.min(config.intraday?.maxAlertsPerDay ?? DEFAULT_INTRADAY_ALERTS, config.risk.maxAlertsPerDay);
}

/**
 * The state and config an intraday idea is ruled with: the shared daily budget first (morning plans,
 * intraday ideas and watch-list pings, `risk.maxAlertsPerDay`), then the intraday share inside it. Whichever
 * is spent names the watch-only reason.
 */
export function intradayRuling(
  state: DeskState,
  config: DeskConfig,
): { state: DeskState; config: DeskConfig } {
  const share = intradayBudget(config);
  const used = state.intradayAlertsToday ?? 0;
  if (state.alertsToday >= config.risk.maxAlertsPerDay || used < share) return { state, config };
  return {
    state: { ...state, alertsToday: used, budgetName: "intraday" },
    config: { ...config, risk: { ...config.risk, maxAlertsPerDay: share } },
  };
}

/** Open day-trade places the pre-market run leaves to the morning plans. */
export const MORNING_DAY_TRADE_PLACES = 1;

/**
 * Why a pre-market idea must leave its day-trade place to the morning plans, or null. Every open day trade
 * still counts against `risk.maxOpenDayTrades` (the Risk Desk's rule); before the open, intraday ideas may
 * hold at most that cap less MORNING_DAY_TRADE_PLACES of them, so the morning list keeps a place without
 * the cap ever growing.
 */
export function morningPlaceHold(state: DeskState, config: DeskConfig): string | null {
  const cap = config.risk.maxOpenDayTrades ?? DEFAULT_MAX_OPEN_DAY_TRADES;
  const places = Math.max(0, cap - MORNING_DAY_TRADE_PLACES);
  const open = [...(state.openDayTrades ?? [])].filter((id) => bucketOf(id) === "intraday").length;
  if (open < places) return null;
  return `before the open, intraday ideas may hold ${places} of the ${cap} day-trade places (${open} open): the rest are kept for the morning plans`;
}

/**
 * A council pick carries its hold in its id ("council-h3"), a quant pick ("quant@v1") holds
 * QUANT_HOLD_DAYS sessions; everything else is a day trade.
 */
const councilHold = (recipeId: string) =>
  QUANT_RECIPE.test(recipeId) ? QUANT_HOLD_DAYS : Number(/^council-h(\d+)$/.exec(recipeId)?.[1] ?? 1);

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
  // Moonshots have their own small daily budget; they don't spend the normal one. Intraday ideas spend
  // the normal one too, and are also counted apart for their share of it (intradayBudget).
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
    // Watch-list pings (flow/stockChecks.ts) spend the same daily budget as alerts.
    alertsToday: alertsThisSession.length - moonshots + watchPingsOn(ledger, today),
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
    // The session these plans trade in, not the bar they were drawn from (the same day as tradeDay above).
    econ: session ? econDay(nextTradingDay(session), config) : null,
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

/**
 * Clears the kill switch you set, from the desk ("resume"), the Run workflow menu or a confirmed /resume
 * on Telegram. It never clears the drawdown halt: that is a risk rule, cleared only by "resume --halt"
 * run by hand on the desk after a review (`halt`). Even then the live drawdown check in the Risk Desk
 * still applies. Every call is kept in the safety log with where it came from. Returns what changed, in
 * plain words; with `config` it also names a live stop that still keeps the desk watch-only.
 */
export function resumeDesk(ledger: Ledger, source: SafetySource, halt = false, config?: DeskConfig): string {
  const wasKilled = ledger.getState("kill_switch") === "on";
  ledger.setState("kill_switch", "off");
  ledger.deleteState(RESUME_ASK);
  const lines = [wasKilled ? "Kill switch off." : "The kill switch was already off."];
  const changes = [wasKilled ? "kill switch off" : "kill switch already off"];
  if (ledger.getState("halted") === "on") {
    if (halt) {
      ledger.setState("halted", "off");
      lines.push("Drawdown halt cleared.");
      changes.push("drawdown halt cleared");
    } else {
      lines.push(
        'The drawdown halt is still on: only "resume --halt", run by hand on the desk after a review, clears it.',
      );
      changes.push("drawdown halt still on");
    }
  }
  ledger.logSafety(source, `resume: ${changes.join(", ")}`);
  const still = phoneStop(ledger) ?? (config ? deskStop(deskState(ledger, config, ""), config) : null);
  lines.push(still ? `Still watch-only: ${still}.` : "New trade ideas start again at the next run.");
  return lines.join(" ");
}

/** The /resume question waiting for its confirm tap (its message id), in the ledger's state. */
export const RESUME_ASK = "resume_ask";

/**
 * Turns the kill switch on, voids any /resume question still waiting for its tap, and keeps the change
 * in the safety log.
 */
export function killSwitchOn(ledger: Ledger, source: SafetySource): void {
  ledger.setState("kill_switch", "on");
  ledger.deleteState(RESUME_ASK);
  ledger.logSafety(source, "kill switch on");
}

/** The calendar's blackout, plus SEC-estimated report dates for stocks the calendar doesn't cover. */
function withEstimates(known: Map<string, string>, session: string, today: string): Map<string, string> {
  if (!session) return known;
  const tradeDay = nextTradingDay(session);
  for (const [symbol, why] of estimatedEarnings(loadCatalysts(today), session, tradeDay, known))
    known.set(symbol, why);
  return known;
}
