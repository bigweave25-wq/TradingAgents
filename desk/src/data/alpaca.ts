import { zonedInstant } from "../core/calendar.ts";
import { DataStalledError, dataFetch, GuardError } from "../core/guard.ts";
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

/**
 * One request to Alpaca. A dropped connection or a timeout becomes a DataError, so the scan records an
 * outage and goes on instead of crashing. A guard refusal is never hidden.
 */
async function reach(
  get: typeof dataFetch,
  url: string,
  headers: Record<string, string>,
  what: string,
): Promise<Response> {
  try {
    return await get(url, headers);
  } catch (error) {
    if (error instanceof DataError || error instanceof GuardError) throw error;
    throw new DataError(`Alpaca unreachable for ${what}: ${(error as Error).message}`);
  }
}

/** How long one `patient` caller waits in all before it takes the next refusal as the answer. */
const PATIENCE_MS = 5 * 60_000;

/**
 * `get` that waits out a busy minute instead of giving up. The free plan allows 200 calls a minute and
 * answers 429 past that, and an evening's grading asks for far more. Only for runs after the close: a live
 * scan would rather miss a price than wait for one. A guard refusal is never retried.
 */
export function patient(
  get: typeof dataFetch = dataFetch,
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
): typeof dataFetch {
  let left = PATIENCE_MS;
  return async (url, headers) => {
    for (let attempt = 0; ; attempt++) {
      let res: Response | null = null;
      let failure: unknown;
      try {
        res = await get(url, headers);
        if (res.status !== 429 && res.status < 500) return res;
      } catch (error) {
        if (error instanceof GuardError || error instanceof DataStalledError) throw error;
        failure = error;
      }
      const asked = Number(res?.headers.get("Retry-After"));
      const wait = Number.isFinite(asked) && asked > 0 ? asked * 1000 : 4000 * 2 ** attempt;
      if (attempt >= 4 || wait > left) {
        if (res) return res;
        throw failure;
      }
      left -= wait;
      await sleep(wait);
    }
  };
}

/**
 * Minute bars that are asked for once: grading, the paper tickets and the wait test read the same
 * finished sessions. An empty answer is asked for again, as the bars may still be on their way.
 */
export function remembered(source: MinuteBarsProvider): MinuteBarsProvider {
  const seen = new Map<string, MinuteBar[]>();
  return {
    name: source.name,
    async minuteBars(symbol, date) {
      const key = `${symbol} ${date}`;
      const known = seen.get(key);
      if (known) return known;
      const bars = await source.minuteBars(symbol, date);
      if (bars.length) seen.set(key, bars);
      return bars;
    },
  };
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
      const res = await reach(
        get,
        `${BASE}/${encodeURIComponent(symbol)}/bars?${q}`,
        headers,
        `${symbol} minute bars`,
      );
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
  /** Volume-weighted average price so far, when the bars carry it (pre-market only). */
  vwap?: number;
}

/**
 * Today's bars so far for many symbols in one call (Alpaca's snapshots). The free plan's live data is
 * the IEX feed: one exchange's trades, so the day's high and low can sit inside the whole market's.
 */
/**
 * Today's pre-market bar so far, for many symbols at once: Alpaca's 5-minute bars from 4:00 AM New York
 * time, rolled into one bar. It asks for the consolidated SIP feed up to 16 minutes ago (the free plan
 * allows SIP data older than 15 minutes, and it covers pre-market from 4:00 AM) and falls back to the
 * free IEX feed, whose pre-market starts later. Pre-market trading is thin, so this is a rough picture.
 */
export async function alpacaPreMarket(
  keys: AlpacaKeys,
  symbols: readonly string[],
  date: string,
  get: typeof dataFetch = dataFetch,
  now: Date = new Date(),
): Promise<Map<string, LiveQuote>> {
  const out = new Map<string, LiveQuote>();
  if (symbols.length === 0) return out;
  const headers = { "APCA-API-KEY-ID": keys.keyId, "APCA-API-SECRET-KEY": keys.secret };
  const startAt = zonedInstant(date, "04:00", "America/New_York");
  const start = startAt.toISOString();
  const delayedEnd = new Date(now.getTime() - 16 * 60_000);
  type Raw = { t: string; o: number; h: number; l: number; c: number; v: number; vw?: number };
  const bars = new Map<string, Raw[]>();
  let feed: "sip" | "iex" = delayedEnd > startAt ? "sip" : "iex";
  for (let i = 0; i < symbols.length; i += 100) {
    const chunk = symbols.slice(i, i + 100);
    let token: string | undefined;
    for (let page = 0; page < 20; page++) {
      const q = new URLSearchParams({
        symbols: chunk.join(","),
        timeframe: "5Min",
        start,
        ...(feed === "sip" ? { end: delayedEnd.toISOString() } : {}),
        feed,
        limit: "10000",
        sort: "asc",
      });
      if (token) q.set("page_token", token);
      const res = await reach(get, `${BASE}/bars?${q}`, headers, "pre-market bars");
      if (res.status === 403 && feed === "sip") {
        // The plan doesn't include delayed SIP: start this chunk again on IEX.
        feed = "iex";
        token = undefined;
        page = -1;
        continue;
      }
      if (!res.ok) throw new DataError(`Alpaca answered ${res.status} for pre-market bars`);
      const body = (await res.json()) as {
        bars?: Record<string, Raw[] | null> | null;
        next_page_token?: string | null;
      };
      for (const [symbol, list] of Object.entries(body.bars ?? {}))
        bars.set(symbol, [...(bars.get(symbol) ?? []), ...(list ?? [])]);
      token = body.next_page_token ?? undefined;
      if (!token) break;
    }
  }
  for (const [symbol, list] of bars) {
    const first = list[0];
    const last = list.at(-1);
    if (!first || !last) continue;
    out.set(symbol, {
      symbol,
      today: {
        date,
        open: first.o,
        high: Math.max(...list.map((b) => b.h)),
        low: Math.min(...list.map((b) => b.l)),
        close: last.c,
        volume: list.reduce((sum, b) => sum + b.v, 0),
      },
      last: last.c,
      at: last.t,
      ...vwapOf(list),
    });
  }
  return out;
}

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
    const res = await reach(get, `${BASE}/snapshots?${q}`, headers, "snapshots");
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

/** Volume-weighted average of 5-minute bars, using each bar's own VWAP when Alpaca sends it. */
function vwapOf(list: readonly { h: number; l: number; c: number; v: number; vw?: number }[]): {
  vwap?: number;
} {
  let pv = 0;
  let vol = 0;
  for (const b of list) {
    if (!(b.v > 0)) continue;
    pv += (b.vw ?? (b.h + b.l + b.c) / 3) * b.v;
    vol += b.v;
  }
  return vol > 0 ? { vwap: Math.round((pv / vol) * 10_000) / 10_000 } : {};
}

/**
 * One day's 1-minute bars with volume, from 4:00 AM New York (pre-market) to the close, for the lab's
 * gap test (lab/gapGo.ts). Historical SIP first, IEX when the plan doesn't include it.
 */
export async function alpacaDayMinutes(
  keys: AlpacaKeys,
  symbol: string,
  date: string,
  get: typeof dataFetch = dataFetch,
): Promise<{ t: string; open: number; high: number; low: number; close: number; volume: number }[]> {
  const headers = { "APCA-API-KEY-ID": keys.keyId, "APCA-API-SECRET-KEY": keys.secret };
  for (const feed of ["sip", "iex"] as const) {
    const out: { t: string; open: number; high: number; low: number; close: number; volume: number }[] = [];
    let token: string | null = null;
    let forbidden = false;
    for (let page = 0; page < 10; page++) {
      const q = new URLSearchParams({
        timeframe: "1Min",
        start: zonedInstant(date, "04:00", "America/New_York").toISOString(),
        end: zonedInstant(date, "16:00", "America/New_York").toISOString(),
        adjustment: "split",
        feed,
        limit: "10000",
      });
      if (token) q.set("page_token", token);
      const res = await reach(
        get,
        `${BASE}/${encodeURIComponent(symbol)}/bars?${q}`,
        headers,
        `${symbol} minute bars`,
      );
      if (res.status === 403 && feed === "sip") {
        forbidden = true;
        break;
      }
      if (!res.ok) throw new DataError(`Alpaca answered ${res.status} for ${symbol} minute bars`);
      const body = (await res.json()) as {
        bars?: { t: string; o: number; h: number; l: number; c: number; v: number }[] | null;
        next_page_token?: string | null;
      };
      for (const b of body.bars ?? [])
        out.push({ t: b.t, open: b.o, high: b.h, low: b.l, close: b.c, volume: b.v });
      token = body.next_page_token ?? null;
      if (!token) break;
    }
    if (!forbidden) return out.sort((a, b) => a.t.localeCompare(b.t));
  }
  return [];
}
