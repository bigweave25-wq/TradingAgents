import { nextTradingDay } from "../core/calendar.ts";
import { newYorkNow } from "../core/clock.ts";
import type { Ledger } from "../core/db.ts";
import type { Alert, Proposal } from "../core/types.ts";
import { html } from "../notify/fancy.ts";

/**
 * Exit cues for the ideas that count as taken (Paper trade it, or no tap with auto-take on): one
 * Telegram line each time the price reaches the next step of the plan, from the live prices of the
 * intraday runs. The desk already plays
 * these steps on paper; this tells you when, so you can do the same by hand. Nothing is placed for you.
 *
 * The steps are the ones the paper engine grades (engine/grade.ts, engine/gradeMinutes.ts), so following
 * them gives the graded result: the stop stays where the plan put it, also after target 1, and moves to
 * the entry only for a multi-day plan with its own `breakEvenR`, from the session after it got there.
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
  p: Pick<
    Proposal,
    "symbol" | "side" | "entryLow" | "entryHigh" | "stop" | "target1" | "target2" | "breakEvenR" | "exit"
  >;
  last: number;
  sent: ReadonlySet<Cue>;
  /** A day trade within OUT_BY_WARN_MINUTES of its out-by time (or past it). */
  nearOutBy: boolean;
  /** A day trade never moves its stop to the entry, whatever its rule says. */
  dayTrade: boolean;
  /** The stop already sits at the entry: the breakeven cue went in an earlier session. */
  atBreakeven?: boolean;
}

/** The cues due now, in order. Once a stop or out-by cue has gone, none follows. Pure. */
export function dueCues({ p, last, sent, nearOutBy, dayTrade, atBreakeven }: CueInput): Cue[] {
  if (sent.has("stop") || sent.has("outby") || !(last > 0)) return [];
  const long = p.side === "long";
  const entry = long ? p.entryHigh : p.entryLow;
  const risk = Math.abs(entry - p.stop);
  const gain = long ? last - entry : entry - last;
  const stop = atBreakeven ? entry : p.stop;
  if (long ? last <= stop : last >= stop) return ["stop"];
  const out: Cue[] = [];
  const noTargets = p.exit === "time" || p.exit === "trail";
  if (!noTargets && !sent.has("target1") && (long ? last >= p.target1 : last <= p.target1))
    out.push("target1");
  if (!dayTrade && p.breakEvenR && !sent.has("breakeven") && risk > 0 && gain >= p.breakEvenR * risk)
    out.push("breakeven");
  if (nearOutBy) out.push("outby");
  return out;
}

const usd = (n: number) => `$${n.toFixed(2)}`;

export function cueText(cue: Cue, p: CueInput["p"], last: number, atBreakeven = false): string {
  const long = p.side === "long";
  const entry = long ? p.entryHigh : p.entryLow;
  const head = `If you're in <b>${html(p.symbol)}</b> (${long ? "BUY" : "SHORT"}), now ${usd(last)}:`;
  switch (cue) {
    case "breakeven":
      return `🔒 ${head} from the next session, move your stop to breakeven, ${usd(entry)}.`;
    case "target1":
      return `🎯 ${head} target 1 reached. ${long ? "Sell" : "Buy back"} half at ${usd(p.target1)}. Keep the stop on the rest at ${usd(atBreakeven ? entry : p.stop)}, with target 2 at ${usd(p.target2)}.`;
    case "stop":
      return atBreakeven
        ? `🛑 ${head} back to breakeven. Get out.`
        : `🛑 ${head} the stop ${usd(p.stop)} was hit. Get out.`;
    case "outby":
      return `⏰ ${head} out-by time is close. Get out of what's left.`;
  }
}

const cueKey = (alertId: string) => `cues:${alertId}`;
/** The New York date the breakeven cue went: the stop sits at the entry from the session after it. */
const breakevenKey = (alertId: string) => `cues-breakeven:${alertId}`;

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
  const today = newYorkNow(now).date;
  for (const t of taken) {
    const last = prices.get(t.p.symbol);
    if (last === undefined) continue;
    const sent = cuesSent(ledger, t.alert.id);
    const nearOutBy =
      t.dayTrade && t.outBy !== null && now.getTime() >= t.outBy.getTime() - OUT_BY_WARN_MINUTES * 60_000;
    const movedOn = ledger.getState(breakevenKey(t.alert.id));
    const atBreakeven = Boolean(movedOn && movedOn < today);
    const due = dueCues({ p: t.p, last, sent, nearOutBy, dayTrade: t.dayTrade, atBreakeven });
    if (due.length === 0) continue;
    await send(due.map((c) => cueText(c, t.p, last, atBreakeven)).join("\n"));
    for (const c of due) sent.add(c);
    if (due.includes("breakeven")) ledger.setState(breakevenKey(t.alert.id), today);
    ledger.setState(cueKey(t.alert.id), JSON.stringify([...sent]));
    n += due.length;
  }
  return n;
}
