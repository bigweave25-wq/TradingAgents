import { isRealFill, type MyFill } from "../core/db.ts";
import type { Side } from "../core/types.ts";

/** The IRS wash-sale window: 30 days either side of a sale at a loss. */
export const WASH_DAYS = 30;

export interface FillFacts {
  fill: MyFill;
  symbol: string;
  side: Side;
}

export interface WashHit {
  symbol: string;
  /** The day you logged the losing exit, YYYY-MM-DD. */
  soldOn: string;
  /** Dollars lost per share. */
  lossPerShare: number;
}

/**
 * The most recent loss you logged on this symbol in the last 30 days, or null.
 * Only your own logged fills count (Telegram replies, or IBKR live fills), never the desk's paper trades
 * and never IBKR paper fills.
 * A loss is a long sold below its entry; a short bought back above it.
 */
export function washSaleHit(symbol: string, fills: readonly FillFacts[], now: Date): WashHit | null {
  const cutoff = now.getTime() - WASH_DAYS * 86_400_000;
  let best: WashHit | null = null;
  let bestAt = -Infinity;
  for (const { fill, symbol: s, side } of fills) {
    if (s !== symbol || fill.exit == null || !isRealFill(fill)) continue;
    const loss = side === "long" ? fill.entry - fill.exit : fill.exit - fill.entry;
    if (!(loss > 0)) continue;
    const at = Date.parse(fill.updatedAt ?? fill.createdAt);
    if (!Number.isFinite(at) || at < cutoff || at > now.getTime() || at <= bestAt) continue;
    bestAt = at;
    best = {
      symbol,
      soldOn: new Date(at).toISOString().slice(0, 10),
      lossPerShare: Math.round(loss * 100) / 100,
    };
  }
  return best;
}

/** The warning line for a new buy alert. Private: it goes to Telegram only. */
export function washSaleLine(hit: WashHit): string {
  return `⚠️ Wash sale: you sold ${hit.symbol} at a loss on ${hit.soldOn} ($${hit.lossPerShare.toFixed(2)}/share). Buying within 30 days can defer that loss for taxes.`;
}
