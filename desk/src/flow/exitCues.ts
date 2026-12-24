import { nextTradingDay } from "../core/calendar.ts";
import type { Ledger } from "../core/db.ts";
import type { Alert, Proposal } from "../core/types.ts";
import { html } from "../notify/fancy.ts";

/**
 * Exit cues for the ideas that count as taken (Paper trade it, or no tap with auto-take on): one
 * Telegram line each time the price reaches the next step of the plan, from the live prices of the
 * intraday runs. The desk already plays
 * these steps on paper; this tells you when, so you can do the same by hand. Nothing is placed for you.
 */
export type Cue = "breakeven" | "target1" | "stop" | "outby";

/** Minutes before the out-by time that the "get out" cue goes. */
export const OUT_BY_WARN_MINUTES = 15;

/**
 * Whether a taken idea trades in the session on `nyDate` (New York): planned from the session before it,
 * so a plan sent the evening before counts as well as a morning or intraday one. Its out-by cue is for
 * this session only.
 */
export function tradesOn(p: Pick<Proposal, "basedOn">, nyDate: string): boolean {
  return nextTradingDay(p.basedOn) === nyDate;
}

export interface CueInput {
  p: Pick<Proposal, "symbol" | "side" | "entryLow" | "entryHigh" | "stop" | "target1" | "breakEvenR">;
  last: number;
  sent: ReadonlySet<Cue>;
  /** A day trade within OUT_BY_WARN_MINUTES of its out-by time (or past it). */
  nearOutBy: boolean;
}

/** The cues due now, in order. Once a stop or out-by cue has gone, none follows. Pure. */
export function dueCues({ p, last, sent, nearOutBy }: CueInput): Cue[] {
  if (sent.has("stop") || sent.has("outby") || !(last > 0)) return [];
  const long = p.side === "long";
  const entry = long ? p.entryHigh : p.entryLow;
  const risk = Math.abs(entry - p.stop);
  const gain = long ? last - entry : entry - last;
  // After the first target, the stop on the rest sits at the entry.
  const stop = sent.has("target1") ? entry : p.stop;
  if (long ? last <= stop : last >= stop) return ["stop"];
  const out: Cue[] = [];
  if (!sent.has("target1") && (long ? last >= p.target1 : last <= p.target1)) out.push("target1");
  else if (!sent.has("target1") && !sent.has("breakeven") && risk > 0 && gain >= (p.breakEvenR ?? 1) * risk)
    out.push("breakeven");
  if (nearOutBy) out.push("outby");
  return out;
}

const usd = (n: number) => `$${n.toFixed(2)}`;

export function cueText(cue: Cue, p: CueInput["p"], last: number, sent: ReadonlySet<Cue>): string {
  const long = p.side === "long";
  const entry = long ? p.entryHigh : p.entryLow;
  const head = `If you're in <b>${html(p.symbol)}</b> (${long ? "BUY" : "SHORT"}), now ${usd(last)}:`;
  switch (cue) {
    case "breakeven":
      return `🔒 ${head} move your stop to breakeven, ${usd(entry)}.`;
    case "target1":
      return `🎯 ${head} target 1 reached. ${long ? "Sell" : "Buy back"} half at ${usd(p.target1)} and move the stop on the rest to ${usd(entry)}.`;
    case "stop":
      return sent.has("target1")
        ? `🛑 ${head} back to breakeven. Get out of the rest.`
        : `🛑 ${head} the stop ${usd(p.stop)} was hit. Get out.`;
    case "outby":
      return `⏰ ${head} out-by time is close. Get out of what's left.`;
  }
}

const cueKey = (alertId: string) => `cues:${alertId}`;

export function cuesSent(ledger: Ledger, alertId: string): Set<Cue> {
  try {
    return new Set(JSON.parse(ledger.getState(cueKey(alertId)) ?? "[]") as Cue[]);
  } catch {
    return new Set();
  }
}

export interface Taken {
  alert: Alert;
  p: CueInput["p"] & { id: string };
  /** A day trade (out by today's out-by time) rather than a swing. */
  dayTrade: boolean;
  outBy: Date | null;
}

/**
 * Sends the due cues for each taken idea and records them, so each goes once. Returns how many went,
 * for the log (which must not name the stocks: Actions logs are public).
 */
export async function sendCues(
  ledger: Ledger,
  taken: readonly Taken[],
  prices: ReadonlyMap<string, number>,
  send: (text: string) => Promise<void>,
  now = new Date(),
): Promise<number> {
  let n = 0;
  for (const t of taken) {
    const last = prices.get(t.p.symbol);
    if (last === undefined) continue;
    const sent = cuesSent(ledger, t.alert.id);
    const nearOutBy =
      t.dayTrade && t.outBy !== null && now.getTime() >= t.outBy.getTime() - OUT_BY_WARN_MINUTES * 60_000;
    const due = dueCues({ p: t.p, last, sent, nearOutBy });
    if (due.length === 0) continue;
    await send(due.map((c) => cueText(c, t.p, last, sent)).join("\n"));
    for (const c of due) sent.add(c);
    if (due.includes("target1")) sent.add("breakeven");
    ledger.setState(cueKey(t.alert.id), JSON.stringify([...sent]));
    n += due.length;
  }
  return n;
}
