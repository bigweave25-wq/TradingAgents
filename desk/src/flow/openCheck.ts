import { newYorkNow } from "../core/clock.ts";
import type { Ledger } from "../core/db.ts";
import type { Bar, Proposal } from "../core/types.ts";
import type { LiveQuote } from "../data/alpaca.ts";
import { html } from "../notify/fancy.ts";
import { topPickOn } from "./topPick.ts";

/**
 * The opening check on the day's top pick, a few minutes before the 9:30 New York open (7:30 MT).
 * True opening-imbalance data (NOII) isn't in Alpaca's free feed, so this reads what is free:
 * where the pre-market price sits against the plan, pre-market volume, pre-market VWAP and SPY.
 */
export const OPEN_CHECK = {
  /** New York minutes the check may run in: 9:15 to 9:29 AM (7:15 to 7:29 MT). */
  from: 9 * 60 + 15,
  to: 9 * 60 + 29,
  /** Skip a long when SPY is down this much pre-market (a short when it's up this much). */
  spyAgainstPct: 1,
  /** Skip when price already ran more than this share of the way from entry to target. */
  chaseShare: 0.5,
  /** Pre-market volume under this share of the 20-day average counts as thin. */
  thinVolume: 0.02,
} as const;

export interface OpenInput {
  p: Pick<Proposal, "symbol" | "side" | "entryLow" | "entryHigh" | "stop" | "target1">;
  pre: LiveQuote | null;
  /** The stock's 20-day average daily volume. */
  avgVolume: number | null;
  /** SPY's pre-market change from yesterday's close, in percent. */
  spyPct: number | null;
}

export interface OpenVerdict {
  verdict: "still good" | "skip" | "no read";
  reasons: string[];
  /** Buy only above the pre-market high (a short: sell only below the pre-market low). */
  trigger?: number;
}

const usd = (n: number) => `$${n.toFixed(2)}`;

/** Still good, skip, or no read (no pre-market prints), with the reasons. Pure. */
export function openVerdict({ p, pre, avgVolume, spyPct }: OpenInput): OpenVerdict {
  if (!pre || !(pre.last > 0)) return { verdict: "no read", reasons: ["no pre-market trades to read"] };
  const long = p.side === "long";
  const px = pre.last;
  const skip: string[] = [];
  const notes: string[] = [];
  const entry = long ? p.entryHigh : p.entryLow;
  if (long ? px <= p.stop : px >= p.stop)
    skip.push(`price ${usd(px)} is already past the stop ${usd(p.stop)}`);
  else if (long ? px >= p.target1 : px <= p.target1)
    skip.push(`price ${usd(px)} already reached the target ${usd(p.target1)}`);
  else {
    const ran = long ? px - entry : entry - px;
    const room = Math.abs(p.target1 - entry);
    if (room > 0 && ran / room > OPEN_CHECK.chaseShare)
      skip.push(`price ${usd(px)} ran over halfway to the target before the open: chasing`);
    else notes.push(`price ${usd(px)} vs entry ${usd(entry)}`);
  }
  if (spyPct != null) {
    const against = long ? spyPct <= -OPEN_CHECK.spyAgainstPct : spyPct >= OPEN_CHECK.spyAgainstPct;
    const s = `SPY ${spyPct >= 0 ? "+" : ""}${spyPct.toFixed(1)}% pre-market`;
    if (against) skip.push(`${s}, against the trade`);
    else notes.push(s);
  }
  if (pre.vwap != null) {
    const above = px >= pre.vwap;
    const withIt = long ? above : !above;
    notes.push(
      `${above ? "above" : "below"} pre-market VWAP ${usd(pre.vwap)}${withIt ? "" : " (money flow against)"}`,
    );
  }
  if (avgVolume && avgVolume > 0) {
    const share = pre.today.volume / avgVolume;
    notes.push(
      `pre-market volume ${(share * 100).toFixed(1)}% of a normal day${share < OPEN_CHECK.thinVolume ? " (thin)" : ""}`,
    );
  }
  // The message says to wait for the pre-market high to break (a short: the low), so the trade has to be
  // worth taking from there, not only from the plan's own entry.
  const trigger = long ? pre.today.high : pre.today.low;
  if (!skip.length && trigger > 0 && (long ? trigger > entry : trigger < entry)) {
    const risk = Math.abs(trigger - p.stop);
    const reward = long ? p.target1 - trigger : trigger - p.target1;
    const where = `the pre-market ${long ? "high" : "low"} ${usd(trigger)}`;
    if (reward < risk)
      skip.push(`from ${where} the trade risks ${usd(risk)} to make ${usd(Math.max(0, reward))}`);
    else notes.push(`${where} is past the plan's entry ${usd(entry)}`);
  }
  return skip.length
    ? { verdict: "skip", reasons: [...skip, ...notes] }
    : { verdict: "still good", reasons: notes, ...(trigger > 0 ? { trigger } : {}) };
}

/** The Telegram message for a verdict. */
export function openCheckText(
  rawSymbol: string,
  side: "long" | "short",
  v: OpenVerdict,
  asOf: string | null,
): string {
  const symbol = html(rawSymbol);
  const head =
    v.verdict === "skip"
      ? `⛔ <b>Opening check: skip ${symbol}</b>`
      : v.verdict === "still good"
        ? `✅ <b>Opening check: ${symbol} still good</b>`
        : `❔ <b>Opening check: no read on ${symbol}</b>`;
  const lines = [
    head,
    `Top pick · ${side === "long" ? "BUY" : "SHORT"} · paper only`,
    ...(v.trigger
      ? [
          side === "long"
            ? `👉 Buy only above <b>${usd(v.trigger)}</b>, the pre-market high.`
            : `👉 Short only below <b>${usd(v.trigger)}</b>, the pre-market low.`,
        ]
      : []),
    ...v.reasons.map((r) => `• ${html(r)}`),
  ];
  if (asOf) lines.push(`<i>Pre-market prices as of ${asOf} (free data runs about 15 minutes behind).</i>`);
  return lines.join("\n");
}

export interface OpenDeps {
  preMarket: (symbols: string[], date: string) => Promise<Map<string, LiveQuote>>;
  dailyBars: (symbol: string) => Promise<Bar[]>;
  send: (text: string) => Promise<void>;
}

const avgVolumeOf = (bars: readonly Bar[]): number | null => {
  const last = bars.slice(-20);
  return last.length ? last.reduce((s, b) => s + b.volume, 0) / last.length : null;
};

const mountain = (iso: string) =>
  `${new Intl.DateTimeFormat("en-US", { timeZone: "America/Denver", hour: "numeric", minute: "2-digit" }).format(new Date(iso))} MT`;

/** New York minutes after midnight as "9:31 AM". */
const nyClock = (minutes: number) => {
  const h = Math.floor(minutes / 60);
  return `${((h + 11) % 12) + 1}:${String(minutes % 60).padStart(2, "0")} ${h < 12 ? "AM" : "PM"}`;
};

/**
 * Runs the opening check once a day, inside the window before the open, when there is a top pick.
 * Returns what it did for the log, without the stock's name (Actions logs are public); null when
 * it didn't run. When no run reached the window, the first run after it says so in the log, once:
 * a missed check must show, not look like a quiet day. Nothing is sent late.
 */
export async function openingCheck(ledger: Ledger, deps: OpenDeps, now = new Date()): Promise<string | null> {
  const ny = newYorkNow(now);
  if (ny.minutes < OPEN_CHECK.from) return null;
  const key = `opencheck:${ny.date}`;
  if (ledger.getState(key)) return null;
  const id = topPickOn(ledger, ny.date);
  const p = id ? ledger.proposal(id) : null;
  if (!p) return null;
  if (ny.minutes > OPEN_CHECK.to) {
    ledger.setState(key, "missed");
    return `opening check missed: this run came at ${nyClock(ny.minutes)} New York, after the ${nyClock(OPEN_CHECK.from).replace(" AM", "")} to ${nyClock(OPEN_CHECK.to)} window`;
  }
  const [pre, bars, spyBars] = await Promise.all([
    deps.preMarket([p.symbol, "SPY"], ny.date),
    deps.dailyBars(p.symbol).catch(() => [] as Bar[]),
    deps.dailyBars("SPY").catch(() => [] as Bar[]),
  ]);
  const spyPre = pre.get("SPY");
  const spyClose = spyBars.filter((b) => b.date < ny.date).at(-1)?.close;
  const spyPct = spyPre && spyClose ? ((spyPre.last - spyClose) / spyClose) * 100 : null;
  const quote = pre.get(p.symbol) ?? null;
  const v = openVerdict({
    p,
    pre: quote,
    avgVolume: avgVolumeOf(bars.filter((b) => b.date < ny.date)),
    spyPct,
  });
  await deps.send(openCheckText(p.symbol, p.side, v, quote ? mountain(quote.at) : null));
  // Marked only once it went: a data or Telegram blip leaves it for the next run in the window.
  ledger.setState(key, "sent");
  return `opening check sent: ${v.verdict}`;
}
