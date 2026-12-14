import type { TicketRow } from "../core/db.ts";
import type { Bar, DeskConfig } from "../core/types.ts";
import { gateScore } from "../exec/engine.ts";

/** One trade in the feed. Fields are left out when they are not known yet. */
export interface FeedTrade {
  symbol: string;
  side: "long" | "short";
  qty: number;
  /** Fill price; left out for a ticket still waiting to fill. */
  price?: number;
  /** Dollars after costs; left out until settled. */
  pnl?: number;
  date: string;
}

/**
 * The public desk.json feed, published beside the dashboard for other apps to read. Paper results only:
 * your own fills are private and are never in it.
 */
export interface DeskFeed {
  updated_at: string;
  paper: { balance: number; open_positions: FeedTrade[]; closed_trades: FeedTrade[] };
  gate: { done: number; target: number };
  vs_spy?: { desk_pct: number; spy_pct: number };
}

export function deskFeed(
  tickets: readonly TicketRow[],
  config: DeskConfig,
  spy: readonly Bar[] | null,
  now = new Date(),
): DeskFeed {
  const gate = gateScore(tickets, config, spy);
  const closed = tickets
    .filter((t) => t.state === "settled" && t.result && t.result.fill !== null)
    .map((t) => ({
      symbol: t.ticket.symbol,
      side: t.ticket.side,
      qty: t.ticket.quantity,
      price: t.result?.fill as number,
      pnl: t.result?.pnl as number,
      date: t.result?.tradeDate as string,
    }));
  const open = tickets
    .filter((t) => t.state === "working")
    .map((t) => ({
      symbol: t.ticket.symbol,
      side: t.ticket.side,
      qty: t.ticket.quantity,
      date: t.ticket.timeLimit.session ?? t.ticket.timeLimit.after,
    }));
  const balance = Math.round((config.account.size + closed.reduce((s, t) => s + t.pnl, 0)) * 100) / 100;
  return {
    updated_at: now.toISOString(),
    paper: { balance, open_positions: open, closed_trades: closed },
    gate: { done: gate.trades, target: gate.needed },
    ...(gate.returnPct !== null && gate.spyReturnPct !== null
      ? { vs_spy: { desk_pct: gate.returnPct, spy_pct: gate.spyReturnPct } }
      : {}),
  };
}
