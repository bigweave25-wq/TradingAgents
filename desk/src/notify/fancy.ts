// The dressed-up phone alert: a Telegram HTML caption with bold labels and a few icons, and the rows of
// buttons under it (the three tap buttons, then Open card and Details). The numbers a beginner acts on
// come first, one per line. Paper only: nothing here can trade.

import { clockLabel } from "../core/clock.ts";
import type { Outcome, Proposal } from "../core/types.ts";
import type { LikelyRange } from "../engine/range.ts";
import type { OrderTicket } from "../exec/ticket.ts";
import { type Button, type Buttons, CAPTION_MAX } from "./telegram.ts";

/** Escapes text for Telegram HTML. */
export const html = (s: string) =>
  s.replace(/[&<>]/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[ch] ?? ch);

const usd = (x: number) => `$${x.toFixed(2)}`;

export interface CaptionInput {
  p: Pick<
    Proposal,
    "symbol" | "side" | "agent" | "entryLow" | "entryHigh" | "target1" | "stop" | "why" | "anchor"
  >;
  /** The 1-10 score, shown as given. */
  score: number;
  /** Marks the score rough: too few graded trades behind it yet. */
  rough?: boolean;
  /** The likely 5-day range, when one could be drawn. */
  range?: LikelyRange | null;
  /** e.g. "Out by 1:45 PM MT". */
  hold?: string;
  /** The day's top pick: a gold line leads the caption. */
  top?: boolean;
  /** The top pick's ticket, written out as its brackets to enter by hand before the open. */
  ticket?: CardTicket | undefined;
  /** A private warning shown above the hold line, e.g. a wash-sale note. */
  warn?: string | undefined;
}

/** Score as text: whole numbers plain, anything else to two places. */
export const scoreText = (score: number) => (Number.isInteger(score) ? String(score) : score.toFixed(2));

/**
 * The alert caption, e.g.
 *   🟢 AAPL · BUY · 8/10
 *   💵 Buy near $190.00
 *   🎯 Sell at $196.00
 *   🛑 Out at $187.00
 * then the range, why, and hold. The why is shortened so the whole caption fits Telegram's limit.
 */
export function alertCaption({ p, score, range, hold, rough, top, warn, ticket }: CaptionInput): string {
  const long = p.side === "long";
  const head = `${long ? "🟢" : "🟣"} <b>${html(p.symbol)} · ${long ? "BUY" : "SHORT"}</b> · score <b>${scoreText(score)}/10</b>${rough ? " (rough)" : ""}`;
  const lines = [
    ...(top ? ["⭐ <b>TOP PICK OF THE DAY</b> · same-day hold · unproven until graded"] : []),
    head,
    long ? `💵 Buy near <b>${usd(p.entryHigh)}</b>` : `💵 Sell short near <b>${usd(p.entryLow)}</b>`,
    long ? `🎯 Sell at <b>${usd(p.target1)}</b>` : `🎯 Buy back at <b>${usd(p.target1)}</b>`,
    `🛑 Out at <b>${usd(p.stop)}</b>`,
  ];
  if (range) lines.push(`📏 Likely ${range.days}-day range ${usd(range.low)}–${usd(range.high)}`);
  if (ticket && ticket.quantity > 0) lines.push(...bracketLines(ticket));
  const tail = [...(warn ? [html(warn)] : []), `⏰ ${html(hold ?? "Day trade")} · paper only`];
  const why = p.why.replace(/\s+/g, " ").trim();
  const fixed = [...lines, "💡 <i></i>", ...tail].join("\n").length;
  const room = Math.max(0, CAPTION_MAX - fixed - 20);
  const short = why.length > room ? `${why.slice(0, Math.max(0, room - 1)).trimEnd()}…` : why;
  return [...lines, `💡 <i>${html(short)}</i>`, ...tail].join("\n");
}

/** The follow-up caption for an alerted idea that hit its target or stop; null for anything else. */
export function followCaption(p: Pick<Proposal, "symbol" | "side">, worst: Outcome): string | null {
  const r = `${worst.r >= 0 ? "+" : ""}${worst.r.toFixed(2)}R`;
  const dir = p.side === "long" ? "Buy" : "Short";
  if (worst.status === "target1" || worst.status === "target2")
    return `🎯 <b>${html(p.symbol)} hit its target</b> (${dir})\n✅ <b>${r}</b> on paper`;
  if (worst.status === "stop")
    return `🛑 <b>${html(p.symbol)} was stopped out</b> (${dir})\n🟠 <b>${r}</b> on paper. The small loss was the plan.`;
  return null;
}

/** The second row under an alert: Open card (when the app's address is known) and Details. */
export function linkRow(link: string | null, details = true): Button[] {
  return [
    ...(link ? [{ text: "📱 Open card", url: link }] : []),
    ...(details ? [["📋 Details", "details"] as Button] : []),
  ];
}

/** The alert's buttons: the three taps, then Open card and Details. */
export function alertButtons(taps: Button[], link: string | null): Buttons {
  return [taps, linkRow(link)];
}

/** The ticket fields the card writes out. */
export type CardTicket = Pick<
  OrderTicket,
  "side" | "quantity" | "entry" | "stop" | "targets" | "plan" | "timeLimit"
>;

/** Plan fields a broker bracket reproduces, as the IBKR bridge checks (broker/ibkr_bridge/orders.py). */
function notABracket(plan: CardTicket["plan"]): string | null {
  if (!plan) return null;
  if (plan.anchor) return `it enters ${plan.anchor === "open" ? "at the open" : "on a pullback"}`;
  if (plan.exit) return `it exits by ${plan.exit === "trail" ? "a trailing stop" : "time"}`;
  if (plan.gapHalf) return "it trades half size when the stock gaps";
  return null;
}

/**
 * The owner's rule for a real account: at most this percent of it in one trade (the IBKR bridge's
 * `max_pct_of_netliq_per_ticket`, broker/ibkr_bridge/settings.py).
 */
export const OWN_ACCOUNT_PCT_PER_TRADE = 10;

/**
 * The top pick's ticket written out as the orders to type into your own broker before 7:30 AM MT, so
 * the exits run while you're at work. Built from the ticket itself, so its orders are the ticket's: a
 * stop-limit entry from the near end of the range to the far end, and one bracket per half, each with
 * its own target and the shared stop. The shares are the paper ticket's, sized for the desk's paper
 * account, not for yours; the card says so and gives the per-trade cap to size it down by (the IBKR
 * bridge cuts its own orders to its caps the same way). Text only: the desk sends nothing to any broker.
 *
 * The entry is a stop-limit, the way the paper engine grades it: a buy starts once price trades up to the
 * near end of the range, and never above the far end. A plain limit would fill on a gap down through the
 * stop, and the stop would then fire at once. The order can't see the open, so a line says to cancel it
 * if the stock opens past the far end (the paper engine counts that as expired). Plans that enter at the
 * open or on a pullback, and the other shapes a bracket can't play, get no bracket.
 */
export function bracketLines(t: CardTicket): string[] {
  const long = t.side === "long";
  const skip = notABracket(t.plan);
  if (skip)
    return [`🕖 No hand bracket for this one: ${skip}, which a bracket order can't do. Use the ticket.`];
  const near = long ? t.entry.low : t.entry.high;
  const far = long ? t.entry.high : t.entry.low;
  const open = long ? "BUY" : "SELL SHORT";
  const close = long ? "SELL" : "BUY";
  // One bracket per half with shares in it, as the bridge sends them (a 1-share ticket is one bracket).
  const halves = t.targets.filter((x) => x.quantity > 0);
  const n = halves.length;
  const value = `$${Math.round(t.quantity * far).toLocaleString("en-US")}`;
  const pct = OWN_ACCOUNT_PCT_PER_TRADE;
  return [
    `🕖 <b>Set before 7:30 AM MT</b> (${n === 1 ? "1 bracket" : `${n} brackets`}, Day):`,
    `⚠️ ${t.quantity} shares (${value}) is the paper ticket's size, not yours: put at most ${pct}% of your own account in one trade (${pct}% of it divided by ${usd(far)} a share, split between the brackets).`,
    ...halves.map(
      (x, i) =>
        `${n > 1 ? `${i + 1}) ` : ""}${open} ${x.quantity} STOP LIMIT stop ${usd(near)} limit ${usd(far)} · take profit ${close} LIMIT ${usd(x.price)} · stop loss ${close} STOP ${usd(t.stop)}`,
    ),
    long ? `Cancel it if it opens above ${usd(far)}.` : `Cancel it if it opens below ${usd(far)}.`,
    `Flat by ${clockLabel(t.timeLimit.outBy)} ${html(t.timeLimit.timezone)}: cancel what's left and close.`,
  ];
}
