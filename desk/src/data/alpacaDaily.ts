import { DataStalledError, dataFetch } from "../core/guard.ts";
import type { Bar } from "../core/types.ts";
import type { AlpacaKeys } from "./alpaca.ts";
import { type DailyBarsProvider, DataError } from "./provider.ts";

const STOCKS = "https://data.alpaca.markets/v2/stocks/bars";
const CRYPTO = "https://data.alpaca.markets/v1beta3/crypto/us/bars";
const DAY_MS = 86_400_000;

/** Where a year of daily history starts: the default span of `dailyBars` and of a scan's prefetch. */
export const historyStart = (now: Date = new Date()): string =>
  new Date(now.getTime() - 366 * DAY_MS).toISOString().slice(0, 10);

/** A crypto pair ("BTC/USD") rather than a stock ticker. */
export const isCrypto = (symbol: string): boolean => symbol.includes("/");

type Raw = { t: string; o: number; h: number; l: number; c: number; v: number };

const nyDate = (iso: string) =>
  new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }).format(new Date(iso));

/** Daily bars that also loads many symbols at once, so a scan of the whole market takes a few calls. */
export interface BatchDailyBars extends DailyBarsProvider {
  /** Loads daily bars from `start` for every symbol, in batches. Later `dailyBars` calls reuse them. */
  prefetch(symbols: readonly string[], start: string): Promise<void>;
}

/**
 * Alpaca's daily bars (data.alpaca.markets only): stocks split and dividend adjusted, from the
 * consolidated SIP feed up to 16 minutes ago (free on the basic plan), or the IEX feed when the plan
 * refuses SIP; crypto from Alpaca's own crypto feed, one bar per UTC day. A crypto day still trading is
 * left out: plans and grades use finished days only. A stock's unfinished session is dropped by
 * `completedBars`, as for every provider.
 */
/** Symbols per prefetch batch: one failed batch costs at most this many single-symbol calls later. */
const PREFETCH_BATCH = 200;

export function alpacaDaily(
  keys: AlpacaKeys | null,
  get: typeof dataFetch = dataFetch,
  clock: () => Date = () => new Date(),
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
): BatchDailyBars {
  const headers: Record<string, string> = keys
    ? { "APCA-API-KEY-ID": keys.keyId, "APCA-API-SECRET-KEY": keys.secret }
    : {};
  const cache = new Map<string, { start: string; bars: Bar[] }>();
  let feed: "sip" | "iex" = "sip";

  async function call(url: string): Promise<Response> {
    for (let attempt = 0; ; attempt++) {
      let res: Response;
      try {
        res = await get(url, headers);
      } catch (error) {
        if (error instanceof DataStalledError) throw new DataError(error.message);
        // A dropped connection is retried like a busy minute, then reported as missing data.
        if (attempt < 4) {
          await sleep(2000 * 2 ** attempt);
          continue;
        }
        throw new DataError(`Alpaca unreachable: ${(error as Error).message}`);
      }
      // The free plan allows 200 calls a minute; a busy minute answers 429 for a moment.
      if ((res.status === 429 || res.status >= 500) && attempt < 4) {
        const wait = Number(res.headers.get("Retry-After"));
        await sleep(Number.isFinite(wait) && wait > 0 ? wait * 1000 : 2000 * 2 ** attempt);
        continue;
      }
      return res;
    }
  }

  async function load(symbols: readonly string[], start: string, end?: string): Promise<Map<string, Bar[]>> {
    const out = new Map<string, Bar[]>();
    const now = clock();
    const stocks = symbols.filter((s) => !isCrypto(s));
    const crypto = symbols.filter(isCrypto);
    const endAt = new Date(now.getTime() - 16 * 60_000);
    const endIso = end
      ? new Date(Math.min(Date.parse(`${end}T23:59:00Z`), endAt.getTime())).toISOString()
      : endAt.toISOString();
    for (const [base, list, chunkSize] of [
      [STOCKS, stocks, 200],
      [CRYPTO, crypto, 50],
    ] as const) {
      for (let i = 0; i < list.length; i += chunkSize) {
        const chunk = list.slice(i, i + chunkSize);
        let token: string | undefined;
        for (let page = 0; page < 200; page++) {
          const q = new URLSearchParams({
            symbols: chunk.join(","),
            timeframe: "1Day",
            start: `${start}T00:00:00Z`,
            limit: "10000",
            sort: "asc",
          });
          if (base === STOCKS) {
            q.set("adjustment", "all");
            q.set("feed", feed);
            if (feed === "sip") q.set("end", endIso);
          } else if (end) q.set("end", endIso);
          if (token) q.set("page_token", token);
          const res = await call(`${base}?${q}`);
          if (res.status === 403 && base === STOCKS && feed === "sip") {
            feed = "iex";
            token = undefined;
            page = -1;
            continue;
          }
          if (!res.ok) throw new DataError(`Alpaca answered ${res.status} for daily bars`);
          const body = (await res.json()) as {
            bars?: Record<string, Raw[] | null> | null;
            next_page_token?: string | null;
          };
          for (const [symbol, raw] of Object.entries(body.bars ?? {})) {
            const bars = out.get(symbol) ?? [];
            for (const b of raw ?? []) {
              if (base === CRYPTO && Date.parse(b.t) + DAY_MS > now.getTime()) continue;
              const date = base === CRYPTO ? b.t.slice(0, 10) : nyDate(b.t);
              bars.push({ date, open: b.o, high: b.h, low: b.l, close: b.c, volume: b.v });
            }
            out.set(symbol, bars);
          }
          token = body.next_page_token ?? undefined;
          if (!token) break;
        }
      }
    }
    for (const [symbol, bars] of out) {
      const byDate = new Map(bars.map((b) => [b.date, b]));
      out.set(
        symbol,
        [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date)),
      );
    }
    return out;
  }

  const yearAgo = () => historyStart(clock());

  return {
    name: "Alpaca",
    async prefetch(symbols, start) {
      const need = symbols.filter((s) => {
        const hit = cache.get(s);
        return !hit || hit.start > start;
      });
      if (need.length === 0) return;
      // Cache each batch as it lands, so one failed batch doesn't send every symbol back one by one.
      let failed: unknown = null;
      for (let i = 0; i < need.length; i += PREFETCH_BATCH) {
        const batch = need.slice(i, i + PREFETCH_BATCH);
        try {
          const loaded = await load(batch, start);
          for (const s of batch) cache.set(s, { start, bars: loaded.get(s) ?? [] });
        } catch (error) {
          if (!(error instanceof DataError)) throw error;
          failed = error;
        }
      }
      if (failed && !need.some((s) => cache.has(s))) throw failed;
    },
    async dailyBars(symbol, start, end) {
      const from = start ?? yearAgo();
      let hit = cache.get(symbol);
      if (!hit || hit.start > from) {
        const loaded = await load([symbol], from, end);
        hit = { start: from, bars: loaded.get(symbol) ?? [] };
        if (!end) cache.set(symbol, hit);
      }
      const bars = hit.bars.filter((b) => b.date >= from && (!end || b.date <= end));
      if (bars.length === 0) throw new DataError(`Alpaca has no daily bars for ${symbol}`);
      return bars;
    },
  };
}

/** Asks `primary` first and `fallback` when it fails, so a gap in one source doesn't drop a symbol. */
export function withFallback(primary: DailyBarsProvider, fallback: DailyBarsProvider): DailyBarsProvider {
  return {
    name: `${primary.name}, then ${fallback.name}`,
    async dailyBars(symbol, start, end) {
      try {
        return await primary.dailyBars(symbol, start, end);
      } catch (error) {
        if (!(error instanceof DataError) || isCrypto(symbol)) throw error;
        return fallback.dailyBars(symbol, start, end);
      }
    },
  };
}
