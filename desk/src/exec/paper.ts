import { spottedIntraday } from "../core/buckets.ts";
import { zonedInstant } from "../core/calendar.ts";
import type { Bar, DeskConfig, Outcome } from "../core/types.ts";
import type { MinuteBarsProvider } from "../data/alpaca.ts";
import { type Costs, type GradePlan, gradeDay } from "../engine/grade.ts";
import { gradeMinutes } from "../engine/gradeMinutes.ts";
import type { ExecutionAdapter, TicketResult } from "./adapter.ts";
import type { OrderTicket } from "./ticket.ts";

/**
 * The paper adapter: fills simulated against real prices, with the same rules, slippage and pessimism
 * as the grader (engine/grade.ts). Given minute bars (Alpaca's free data keys) it plays the day out
 * minute by minute up to the out-by time; otherwise it uses the daily bar and assumes the stop came
 * first whenever the day reached both. It never places an order anywhere.
 */
export class PaperAdapter implements ExecutionAdapter {
  readonly name = "paper";
  readonly paper = true;
  readonly costs: Costs;
  readonly minutes: MinuteBarsProvider | null;
  readonly timezone: string;
  /** Why minute bars weren't used for the last ticket that fell back to the daily bar. */
  lastFallback: string | null = null;

  /** Costs for one ticket, e.g. the lab's harsh costs plus gap and small-float charges (exec/paperCosts.ts). */
  readonly costsFor: ((t: OrderTicket, session: Bar, prev: Bar | null) => Costs) | null;

  constructor(
    costs: Costs,
    minutes: MinuteBarsProvider | null = null,
    timezone = "America/New_York",
    costsFor: ((t: OrderTicket, session: Bar, prev: Bar | null) => Costs) | null = null,
  ) {
    this.costs = costs;
    this.minutes = minutes;
    this.timezone = timezone;
    this.costsFor = costsFor;
  }

  static fromConfig(config: DeskConfig, minutes: MinuteBarsProvider | null = null): PaperAdapter {
    return new PaperAdapter(config.costs, minutes, config.timezone);
  }

  async accept(_ticket: OrderTicket): Promise<void> {
    // Nothing to send: the ledger already holds the ticket, and settle() plays it forward.
  }

  async settle(t: OrderTicket, bars: readonly Bar[]): Promise<TicketResult | null> {
    const at = bars.findIndex((b) => b.date > t.timeLimit.after);
    const session = bars[at];
    if (!session) return null;
    const costs = this.costsFor?.(t, session, bars[at - 1] ?? null) ?? this.costs;
    const [t1, t2] = t.targets;
    const plan: GradePlan = {
      side: t.side,
      entryLow: t.entry.low,
      entryHigh: t.entry.high,
      stop: t.stop,
      target1: t1?.price ?? t.stop,
      target2: t2?.price ?? t1?.price ?? t.stop,
      shares: t.quantity,
      ...t.plan,
    };
    let outcome: Outcome | null = null;
    let dayHasMinutes = false;
    if (this.minutes) {
      try {
        const all = await this.minutes.minuteBars(t.symbol, session.date);
        dayHasMinutes = all.length > 0;
        // An idea spotted during the session only starts at its alert: earlier minutes can't fill it.
        const from = new Date(t.createdAt).getTime();
        const bars = spottedIntraday(t.proposalId) ? all.filter((m) => new Date(m.t).getTime() >= from) : all;
        const outBy = zonedInstant(session.date, t.timeLimit.outBy, this.timezone);
        outcome = gradeMinutes(t.proposalId, plan, bars, outBy, costs);
        if (!outcome) this.lastFallback = `${t.symbol}: no minute bars for ${session.date}`;
      } catch (error) {
        this.lastFallback = `${t.symbol}: ${(error as Error).message}`;
      }
    }
    // An idea spotted during the session is graded only from the minutes after its alert, like the
    // idea itself (flow/review.ts). The daily bar holds prices from before the alert, so it waits.
    // With the day's minutes in hand but none left after the alert, it simply never filled.
    if (!outcome && spottedIntraday(t.proposalId)) {
      if (!dayHasMinutes) {
        this.lastFallback = `${t.symbol}: intraday ticket waits for minute bars`;
        return null;
      }
      outcome = {
        proposalId: t.proposalId,
        order: "worst",
        tradeDate: session.date,
        status: "no_fill",
        fill: null,
        exit: null,
        r: 0,
        pnl: 0,
      };
    }
    const basis = outcome ? "minute" : "daily";
    outcome ??= gradeDay(t.proposalId, plan, session, costs, "worst");
    return {
      basis,
      costs,
      ticketId: t.id,
      tradeDate: outcome.tradeDate,
      status: outcome.status,
      fill: outcome.fill,
      exit: outcome.exit,
      r: outcome.r,
      pnl: outcome.pnl,
    };
  }

  async cancel(_ticket: OrderTicket): Promise<void> {
    // Nothing was sent, so nothing to withdraw; the ledger marks the ticket cancelled.
  }
}
