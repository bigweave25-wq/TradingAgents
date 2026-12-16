import { spottedIntraday } from "../core/buckets.ts";
import { outByFor, zonedInstant } from "../core/calendar.ts";
import type { Ledger, ProposalRow } from "../core/db.ts";
import type { DeskConfig, Outcome } from "../core/types.ts";
import type { MinuteBarsProvider } from "../data/alpaca.ts";
import { type MinuteSettle, settleMinutes } from "../engine/gradeMinutes.ts";
import type { DeskState } from "../risk/riskDesk.ts";

/**
 * One of today's alerts that is already finished: the whole position is out (stopped, out at target 2,
 * or out at target 1 and then stopped on the rest), or its entry can never fill (expired at the open).
 * An entry that never filled has `pnl` 0.
 */
export interface ClosedToday {
  proposalId: string;
  symbol: string;
  status: Outcome["status"];
  pnl: number;
}

/**
 * Today's alerts that already closed, read from minute bars up to `now`. The evening review grades the
 * day once it is over; until then the daily stop, the 2-losses rule and no-re-entry-after-a-stop only
 * saw earlier days. This settles today's alerts as far as the minutes go, so those rules work during
 * the session. Nothing here is saved: the evening review still grades each trade once, in full.
 *
 * Only finished trades count: the whole position is out, whatever the status says (target 1 and then a
 * stop on the rest is a finished trade), or the entry can no longer fill (it expired at the open), or
 * the out-by time has passed. A trade still on, or an entry order still working, is left out, gains and
 * losses alike. A trade whose minutes can't be read is listed in `skipped`.
 */
export async function closedToday(
  ledger: Ledger,
  config: DeskConfig,
  session: string,
  tradeDay: string,
  now: Date,
  minutes: MinuteBarsProvider,
): Promise<{ closed: ClosedToday[]; skipped: string[] }> {
  const closed: ClosedToday[] = [];
  const skipped: string[] = [];
  const mine = ledger.ungraded().filter((p) => p.status === "alerted" && p.basedOn === session);
  if (mine.length === 0) return { closed, skipped };
  const outBy = zonedInstant(tradeDay, outByFor(tradeDay, config.outBy, config.timezone), config.timezone);
  const dayOver = now.getTime() >= outBy.getTime();
  const until = dayOver ? outBy : now;
  for (const p of mine) {
    try {
      const s = await gradeSoFar(p, tradeDay, until, config, minutes);
      if (!s) continue;
      // Past the out-by time every trade is over: closed at out-by, or never filled.
      if (s.finished || dayOver)
        closed.push({ proposalId: p.id, symbol: p.symbol, status: s.outcome.status, pnl: s.outcome.pnl });
    } catch (error) {
      skipped.push(`${p.symbol}: ${(error as Error).message}`);
    }
  }
  return { closed, skipped };
}

async function gradeSoFar(
  p: ProposalRow,
  tradeDay: string,
  until: Date,
  config: DeskConfig,
  minutes: MinuteBarsProvider,
): Promise<MinuteSettle | null> {
  const all = await minutes.minuteBars(p.symbol, tradeDay);
  // An idea spotted during the session counts only the minutes after its alert.
  const from = spottedIntraday(p.id) ? new Date(p.createdAt).getTime() : 0;
  const after = all.filter((m) => new Date(m.t).getTime() >= from);
  return settleMinutes(p.id, p, after, until, config.costs);
}

/**
 * Adds today's finished trades to the desk's state, as the evening grades will. Each one frees its place
 * under the day-trade cap; one that never filled adds nothing to the P&L or the loss count.
 */
export function withClosedToday(state: DeskState, closed: readonly ClosedToday[]): DeskState {
  if (closed.length === 0) return state;
  const stopped = new Set(state.stoppedToday);
  // A finished trade is no longer open: it frees its place under the day-trade cap.
  const openDayTrades = new Set(state.openDayTrades ?? []);
  for (const c of closed) openDayTrades.delete(c.proposalId);
  let { equity, peakEquity, pnlToday, pnlThisWeek, lossesToday } = state;
  for (const c of closed) {
    equity += c.pnl;
    peakEquity = Math.max(peakEquity, equity);
    pnlToday += c.pnl;
    pnlThisWeek += c.pnl;
    if (c.pnl < 0) lossesToday++;
    if (c.status === "stop") stopped.add(c.symbol);
  }
  return {
    ...state,
    equity: Math.round(equity * 100) / 100,
    peakEquity: Math.round(peakEquity * 100) / 100,
    pnlToday,
    pnlThisWeek,
    lossesToday,
    stoppedToday: stopped,
    openDayTrades,
  };
}
