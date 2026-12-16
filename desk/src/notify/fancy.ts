// The dressed-up phone alert: a Telegram HTML caption with bold labels and a few icons, and the rows of
// buttons under it (the three tap buttons, then Open card and Details). The numbers a beginner acts on
// come first, one per line. Paper only: nothing here can trade.

import type { Outcome, Proposal } from "../core/types.ts";
import type { LikelyRange } from "../engine/range.ts";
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
  /** The top pick's ready-made bracket, sized by the Risk Desk, to enter by hand before the open. */
  bracket?: { shares: number } | undefined;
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
export function alertCaption({ p, score, range, hold, rough, top, warn, bracket }: CaptionInput): string {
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
  if (bracket && bracket.shares > 0) lines.push(...bracketLines(p, bracket.shares));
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

/**
 * A bracket order written out for the top pick, to type into your own broker before 7:30 AM MT so the
 * exits run while you're at work. Text only: the desk sends nothing to any broker. The whole position
 * comes off at target 1 (the paper plan sells half there; one target is simpler to leave running).
 *
 * The entry is a stop-limit, the way the paper engine grades it: a buy starts once price trades up to the
 * near end of the range, and never above the far end. A plain limit would fill on a gap down through the
 * stop, and the stop would then fire at once. The order can't see the open, so the last line says to
 * cancel it if the stock opens past the far end (the paper engine counts that as expired). Plans that
 * enter at the open or on a pullback get no bracket: this order shape doesn't fit them.
 */
export function bracketLines(
  p: Pick<Proposal, "side" | "entryLow" | "entryHigh" | "target1" | "stop" | "anchor">,
  shares: number,
): string[] {
  if (p.anchor === "open" || p.anchor === "pullback") return [];
  const long = p.side === "long";
  return [
    "🕖 <b>Set before 7:30 AM MT</b> (bracket, Day):",
    long
      ? `BUY ${shares} STOP LIMIT · stop ${usd(p.entryLow)} · limit ${usd(p.entryHigh)} · take profit SELL LIMIT ${usd(p.target1)} · stop loss SELL STOP ${usd(p.stop)}`
      : `SELL SHORT ${shares} STOP LIMIT · stop ${usd(p.entryHigh)} · limit ${usd(p.entryLow)} · take profit BUY LIMIT ${usd(p.target1)} · stop loss BUY STOP ${usd(p.stop)}`,
    long
      ? `Cancel it if it opens above ${usd(p.entryHigh)}.`
      : `Cancel it if it opens below ${usd(p.entryLow)}.`,
  ];
}
