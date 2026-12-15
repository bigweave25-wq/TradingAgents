import { bucketOf } from "../core/buckets.ts";
import { nextTradingDay } from "../core/calendar.ts";
import { newYorkNow, weekStart } from "../core/clock.ts";
import type { Ledger } from "../core/db.ts";
import type { DeskConfig } from "../core/types.ts";
import { estimatedEarnings, loadCatalysts } from "../data/catalysts.ts";
import { earningsBlackout } from "../data/earnings.ts";
import { type PastTrade, protectionsOn } from "../risk/protections.ts";
import type { DeskState } from "../risk/riskDesk.ts";
import { onProbation } from "./probation.ts";

/**
 * The paper account and today's limits, read from the ledger. Only alerted ideas count toward the
 * account: vetoed and shadow ideas are graded too, but nobody would have traded them. Every bucket's
 * alerts count toward the account and its daily and weekly stops; moonshots have their own alert budget.
 */
export function deskState(ledger: Ledger, config: DeskConfig, session: string, now = new Date()): DeskState {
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
  // Moonshots have their own small daily budget; they don't spend the normal one.
  const moonshots = alertsThisSession.filter((a) => bucketOf(a.proposalId) === "moonshot").length;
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
    alertsToday: alertsThisSession.length - moonshots,
    moonshotsToday: moonshots,
    longsToday,
    openTrades: 0, // intraday tracking arrives with Sam and minute bars (step 4)
    symbolsToday,
    stoppedToday,
    coolingOff: guard.coolingOff,
    pause: guard.pause,
    earnings: withEstimates(earningsBlackout(ledger, session, now), session, today),
    probation: onProbation(ledger),
    killSwitch: ledger.getState("kill_switch") === "on",
    halted: ledger.getState("halted") === "on",
  };
}

/** The calendar's blackout, plus SEC-estimated report dates for stocks the calendar doesn't cover. */
function withEstimates(known: Map<string, string>, session: string, today: string): Map<string, string> {
  if (!session) return known;
  const tradeDay = nextTradingDay(session);
  for (const [symbol, why] of estimatedEarnings(loadCatalysts(today), session, tradeDay, known))
    known.set(symbol, why);
  return known;
}
