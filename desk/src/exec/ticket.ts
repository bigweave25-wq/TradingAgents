import { nextTradingDay, outByFor } from "../core/calendar.ts";
import { clockLabel, dayLabel } from "../core/clock.ts";
import type { DeskConfig, ExecutionSettings, Proposal, Side } from "../core/types.ts";

/**
 * A broker-neutral order ticket: everything a person, the paper engine or a future broker adapter needs
 * to act on one alert, in plain fields. It says what to do; it never does it. Sending a ticket anywhere
 * is an adapter's job (exec/adapter.ts), and the only adapter here is the paper one.
 */
export interface OrderTicket {
  /** `ticket:` and the proposal id, so a ticket traces back to its idea and alert. */
  id: string;
  alertId: string;
  proposalId: string;
  symbol: string;
  side: Side;
  action: "buy" | "sell_short";
  quantity: number;
  /** How the quantity was set, in words. */
  sizing: string;
  /** Dollars lost at the stop if filled at the far end of the range, before costs. */
  riskDollars: number;
  /**
   * Enter at the open if the stock opens inside the range; if it opens short of the range, enter when
   * price first reaches the near end; if it opens past the far end, the ticket has expired.
   */
  entry: { at: "open"; low: number; high: number };
  stop: number;
  /** Half the position at the first target, the rest at the second. */
  targets: { price: number; quantity: number }[];
  /**
   * Good for the one session after `after` (`session`, when the market calendar knows it), and flat by
   * `outBy` in the desk's time zone. On an early-close day `outBy` is 15 minutes before the close.
   */
  timeLimit: { after: string; session?: string; outBy: string; timezone: string };
  /**
   * How the idea's rule plays the trade (Proposal.anchor, exit, breakEvenR, gapHalf), so the paper
   * engine grades the ticket the way the journal grades the idea. Absent on plain range-entry ideas.
   */
  plan?: Pick<Proposal, "anchor" | "exit" | "breakEvenR" | "gapHalf">;
  createdAt: string;
}

export const DEFAULT_EXECUTION: ExecutionSettings = { sizing: "risk", gateTrades: 50 };

export function executionSettings(config: DeskConfig): ExecutionSettings {
  return config.execution ?? DEFAULT_EXECUTION;
}

const usd = (x: number) => `$${x.toFixed(2)}`;

/**
 * The ticket's size from the position-size setting. The Risk Desk's size is a ceiling: a fixed size can
 * be smaller, never larger, so no setting can loosen the risk rules.
 */
export function ticketQuantity(
  p: Proposal,
  riskDeskShares: number,
  settings: ExecutionSettings,
): { quantity: number; sizing: string } {
  const far = p.side === "long" ? p.entryHigh : p.entryLow;
  if (settings.sizing === "shares") {
    const asked = settings.shares ?? 0;
    const quantity = Math.min(asked, riskDeskShares);
    return {
      quantity,
      sizing:
        quantity < asked
          ? `fixed ${asked} shares, cut to the Risk Desk's ${riskDeskShares}`
          : `fixed ${asked} shares`,
    };
  }
  if (settings.sizing === "dollars") {
    const dollars = settings.dollars ?? 0;
    const asked = Math.floor(dollars / far);
    const quantity = Math.min(asked, riskDeskShares);
    return {
      quantity,
      sizing:
        quantity < asked
          ? `$${dollars} of stock, cut to the Risk Desk's ${riskDeskShares} shares`
          : `$${dollars} of stock`,
    };
  }
  return { quantity: riskDeskShares, sizing: "the Risk Desk's size" };
}

/** Turns an approved idea into its ticket. */
export function buildTicket(
  p: Proposal,
  riskDeskShares: number,
  config: DeskConfig,
  createdAt: string,
): OrderTicket {
  const { quantity, sizing } = ticketQuantity(p, riskDeskShares, executionSettings(config));
  const session = nextTradingDay(p.basedOn);
  const far = p.side === "long" ? p.entryHigh : p.entryLow;
  const half = Math.floor(quantity / 2);
  const plan = {
    ...(p.anchor ? { anchor: p.anchor } : {}),
    ...(p.exit ? { exit: p.exit } : {}),
    ...(p.breakEvenR !== undefined ? { breakEvenR: p.breakEvenR } : {}),
    ...(p.gapHalf ? { gapHalf: p.gapHalf } : {}),
  };
  return {
    id: `ticket:${p.id}`,
    alertId: `alert:${p.id}`,
    proposalId: p.id,
    symbol: p.symbol,
    side: p.side,
    action: p.side === "long" ? "buy" : "sell_short",
    quantity,
    sizing,
    riskDollars: Math.round(quantity * Math.abs(far - p.stop) * 100) / 100,
    entry: { at: "open", low: p.entryLow, high: p.entryHigh },
    stop: p.stop,
    targets: [
      { price: p.target1, quantity: half },
      { price: p.target2, quantity: quantity - half },
    ],
    timeLimit: {
      after: p.basedOn,
      session,
      outBy: outByFor(session, config.outBy, config.timezone),
      timezone: config.timezoneLabel,
    },
    ...(Object.keys(plan).length > 0 ? { plan } : {}),
    createdAt,
  };
}

/** The ticket in one line, for the alert. */
export function ticketLine(t: OrderTicket): string {
  const verb = t.action === "buy" ? "BUY" : "SELL SHORT";
  const out = t.action === "buy" ? "sell" : "cover";
  const [t1, t2] = t.targets;
  return [
    `PAPER TICKET: ${verb} ${t.quantity} ${t.symbol} at the open inside ${usd(t.entry.low)}-${usd(t.entry.high)},`,
    `stop ${usd(t.stop)}, ${out} ${t1?.quantity} at ${usd(t1?.price ?? 0)} and ${t2?.quantity} at ${usd(t2?.price ?? 0)},`,
    `flat by ${clockLabel(t.timeLimit.outBy)} ${t.timeLimit.timezone} on ${t.timeLimit.session ? dayLabel(t.timeLimit.session) : `the session after ${dayLabel(t.timeLimit.after)}`}.`,
    "The paper engine fills and scores it; no broker gets it.",
  ].join(" ");
}

/**
 * The ticket as an order you can copy field by field into your own broker app. The entry is a
 * stop-limit: it fills at the open when the stock opens inside the range, and when price reaches the near
 * end if it opens short of it. After a gap past the far end the order stays working and can fill on a
 * pullback later that day, while the paper engine counts that day as expired. So the ticket says to cancel
 * it if the stock opens past the far end. The desk sends it nowhere.
 */
export function copyTicket(t: OrderTicket): string {
  const long = t.action === "buy";
  const [t1, t2] = t.targets;
  const near = long ? t.entry.low : t.entry.high;
  const far = long ? t.entry.high : t.entry.low;
  const exit = long ? "Sell" : "Buy to cover";
  if (t.quantity < 1) {
    return "ORDER TICKET: size is 0 shares at this account size and risk, so there is nothing to place.";
  }
  const targets =
    t1 && t2 && t1.quantity > 0
      ? `${exit} ${t1.quantity} at ${usd(t1.price)} and ${t2.quantity} at ${usd(t2.price)} (limit, Day)`
      : `${exit} ${t.quantity} at ${usd(t2?.price ?? t1?.price ?? 0)} (limit, Day)`;
  return [
    "ORDER TICKET (copy it into your app yourself; the desk places nothing)",
    `Symbol: ${t.symbol}`,
    `Side: ${long ? "Buy" : "Sell short"}`,
    `Quantity: ${t.quantity}`,
    `Order type: Stop limit, Day. Stop ${usd(near)}, limit ${usd(far)}`,
    `Cancel it if it opens ${long ? "above" : "below"} ${usd(far)}: the paper record counts that day as expired.`,
    `Stop loss: ${exit} ${t.quantity} at ${usd(t.stop)} (stop, Day)`,
    `Target: ${targets}`,
    `Out by: ${clockLabel(t.timeLimit.outBy)} ${t.timeLimit.timezone}. Cancel whatever is left and close the position.`,
  ].join("\n");
}
