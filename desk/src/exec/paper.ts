import type { Bar, DeskConfig } from "../core/types.ts";
import { type Costs, gradeDay } from "../engine/grade.ts";
import type { ExecutionAdapter, TicketResult } from "./adapter.ts";
import type { OrderTicket } from "./ticket.ts";

/**
 * The paper adapter: fills simulated at the open against real daily prices, with the same rules,
 * slippage and pessimism as the grader (engine/grade.ts). If the bar reached both the stop and a
 * target, it assumes the stop came first. No network, no account, no keys.
 */
export class PaperAdapter implements ExecutionAdapter {
  readonly name = "paper";
  readonly paper = true;
  readonly costs: Costs;

  constructor(costs: Costs) {
    this.costs = costs;
  }

  static fromConfig(config: DeskConfig): PaperAdapter {
    return new PaperAdapter(config.costs);
  }

  async accept(_ticket: OrderTicket): Promise<void> {
    // Nothing to send: the ledger already holds the ticket, and settle() plays it forward.
  }

  async settle(t: OrderTicket, bars: readonly Bar[]): Promise<TicketResult | null> {
    const session = bars.find((b) => b.date > t.timeLimit.after);
    if (!session) return null;
    const [t1, t2] = t.targets;
    const outcome = gradeDay(
      t.proposalId,
      {
        side: t.side,
        entryLow: t.entry.low,
        entryHigh: t.entry.high,
        stop: t.stop,
        target1: t1?.price ?? t.stop,
        target2: t2?.price ?? t1?.price ?? t.stop,
        shares: t.quantity,
      },
      session,
      this.costs,
      "worst",
    );
    return {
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
