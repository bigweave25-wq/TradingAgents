import type { Bar, OutcomeStatus } from "../core/types.ts";
import type { Costs } from "../engine/grade.ts";
import type { OrderTicket } from "./ticket.ts";

/** What became of a ticket once its session is over. */
export interface TicketResult {
  ticketId: string;
  tradeDate: string;
  /** The same words the grader uses: no_fill, expired, stop, target1, target2 or close. */
  status: OutcomeStatus;
  fill: number | null;
  /** Average exit across both halves. */
  exit: number | null;
  r: number;
  /** Dollars, after costs, for the ticket's quantity. */
  pnl: number;
  /** What it was played out on: minute bars (the real order of the day) or the daily bar. */
  basis?: "minute" | "daily";
  /** The costs it was charged, so the money gate can charge them again. Missing on older tickets. */
  costs?: Costs;
}

/**
 * The one place an execution venue plugs in. The desk files tickets with an adapter, then asks it what
 * happened. Only the paper adapter exists, and the desk refuses any adapter that is not paper (see
 * `requirePaper`). AI decides, code enforces, the bridge executes within locks; the desk itself still
 * never places orders; the bridge is a separate program under desk/broker. It reads the tickets the
 * desk writes and is never imported here.
 */
export interface ExecutionAdapter {
  /** Shown on the dashboard and stored with each ticket. */
  readonly name: string;
  /** True for an adapter that only simulates. The desk runs nothing else. */
  readonly paper: boolean;
  /** Takes a new ticket. */
  accept(ticket: OrderTicket): Promise<void>;
  /**
   * What happened to a working ticket, given the symbol's finished daily bars. Null while its session
   * has not finished. (A broker adapter would ask its venue instead of reading bars.)
   */
  settle(ticket: OrderTicket, bars: readonly Bar[]): Promise<TicketResult | null>;
  /** Withdraws a working ticket, e.g. after the kill switch. */
  cancel(ticket: OrderTicket): Promise<void>;
}

export class NotPaperError extends Error {}

/** The desk's rule: paper only. Throws for any adapter that is not a simulation. */
export function requirePaper(adapter: ExecutionAdapter): ExecutionAdapter {
  if (adapter.paper !== true)
    throw new NotPaperError(
      `"${adapter.name}" is not a paper adapter. This desk only simulates; real trades are placed by hand.`,
    );
  return adapter;
}
