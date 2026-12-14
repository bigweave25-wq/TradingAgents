import { zonedInstant } from "../core/calendar.ts";
import { dataFetch } from "../core/guard.ts";
import type { MinuteBar } from "../engine/gradeMinutes.ts";
import { DataError } from "./provider.ts";

/** A source of one session's minute bars, from the opening bell to the close. */
export interface MinuteBarsProvider {
  name: string;
  minuteBars(symbol: string, date: string): Promise<MinuteBar[]>;
}

export interface AlpacaKeys {
  keyId: string;
  secret: string;
}

/** The free market-data keys, when both are set. They read prices only; they cannot trade. */
export function alpacaKeys(env: NodeJS.ProcessEnv = process.env): AlpacaKeys | null {
  // Your repository secrets are ALPACA_API_KEY_ID and ALPACA_API_SECRET_KEY; the shorter names work too.
  const keyId = (env.ALPACA_API_KEY_ID ?? env.ALPACA_API_KEY)?.trim();
  const secret = (env.ALPACA_API_SECRET_KEY ?? env.ALPACA_SECRET_KEY)?.trim();
  return keyId && secret ? { keyId, secret } : null;
}

const BASE = "https://data.alpaca.markets/v2/stocks";

/**
 * Alpaca's market data API (data.alpaca.markets only). Asks for the consolidated SIP feed first and falls
 * back to the free IEX feed when the plan doesn't include SIP for that period.
 */
export function alpacaMinutes(keys: AlpacaKeys, get: typeof dataFetch = dataFetch): MinuteBarsProvider {
  const headers = { "APCA-API-KEY-ID": keys.keyId, "APCA-API-SECRET-KEY": keys.secret };
  async function fetchFeed(
    symbol: string,
    date: string,
    feed: "sip" | "iex",
  ): Promise<MinuteBar[] | "forbidden"> {
    const out: MinuteBar[] = [];
    let token: string | null = null;
    for (let page = 0; page < 10; page++) {
      const q = new URLSearchParams({
        timeframe: "1Min",
        start: zonedInstant(date, "09:30", "America/New_York").toISOString(),
        end: zonedInstant(date, "16:00", "America/New_York").toISOString(),
        adjustment: "split",
        feed,
        limit: "10000",
      });
      if (token) q.set("page_token", token);
      const res = await get(`${BASE}/${encodeURIComponent(symbol)}/bars?${q}`, headers);
      if (res.status === 403 && feed === "sip") return "forbidden";
      if (!res.ok) throw new DataError(`Alpaca answered ${res.status} for ${symbol} minute bars`);
      const body = (await res.json()) as {
        bars?: { t: string; o: number; h: number; l: number; c: number }[] | null;
        next_page_token?: string | null;
      };
      for (const b of body.bars ?? []) out.push({ t: b.t, open: b.o, high: b.h, low: b.l, close: b.c });
      token = body.next_page_token ?? null;
      if (!token) break;
    }
    return out;
  }
  return {
    name: "Alpaca",
    async minuteBars(symbol, date) {
      const sip = await fetchFeed(symbol, date, "sip");
      const bars = sip === "forbidden" ? await fetchFeed(symbol, date, "iex") : sip;
      return bars === "forbidden" ? [] : bars.sort((a, b) => a.t.localeCompare(b.t));
    },
  };
}

/** Where a stock stands during the session: today's bar so far and the last trade. */
export interface LiveQuote {
  symbol: string;
  /** Today's bar so far, dated with the session's New York date. */
  today: { date: string; open: number; high: number; low: number; close: number; volume: number };
  last: number;
  /** When the last trade printed, as an ISO instant. */
  at: string;
}

/**
 * Today's bars so far for many symbols in one call (Alpaca's snapshots). The free plan's live data is
 * the IEX feed: one exchange's trades, so the day's high and low can sit inside the whole market's.
 */
export async function alpacaSnapshots(
  keys: AlpacaKeys,
  symbols: readonly string[],
  get: typeof dataFetch = dataFetch,
): Promise<Map<string, LiveQuote>> {
  const out = new Map<string, LiveQuote>();
  if (symbols.length === 0) return out;
  const headers = { "APCA-API-KEY-ID": keys.keyId, "APCA-API-SECRET-KEY": keys.secret };
  for (let i = 0; i < symbols.length; i += 100) {
    const chunk = symbols.slice(i, i + 100);
    const q = new URLSearchParams({ symbols: chunk.join(","), feed: "iex" });
    const res = await get(`${BASE}/snapshots?${q}`, headers);
    if (!res.ok) throw new DataError(`Alpaca answered ${res.status} for snapshots`);
    const body = (await res.json()) as Record<
      string,
      {
        latestTrade?: { t: string; p: number } | null;
        dailyBar?: { t: string; o: number; h: number; l: number; c: number; v: number } | null;
      } | null
    >;
    for (const symbol of chunk) {
      const s = body[symbol];
      const bar = s?.dailyBar;
      const trade = s?.latestTrade;
      if (!bar || !trade) continue;
      const date = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }).format(new Date(bar.t));
      out.set(symbol, {
        symbol,
        today: {
          date,
          open: bar.o,
          high: Math.max(bar.h, trade.p),
          low: Math.min(bar.l, trade.p),
          close: trade.p,
          volume: bar.v,
        },
        last: trade.p,
        at: trade.t,
      });
    }
  }
  return out;
}
