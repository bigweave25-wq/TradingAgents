import { DataStalledError, dataFetch } from "../core/guard.ts";
import type { Bar } from "../core/types.ts";
import { type DailyBarsProvider, DataError } from "./provider.ts";

const BASE_URL = (process.env.TAURIC_BASE_URL ?? "https://api.tauric.ai").replace(/\/+$/, "");

interface BarsResponse {
  data?: {
    date: string;
    open: number;
    high: number;
    low: number;
    close: number;
    volume: number | null;
    session_complete?: boolean;
  }[];
  coverage?: { continue_end?: string | null };
  error?: { message?: string; code?: string };
}

function apiKey(): string {
  const key = process.env.TAURIC_API_KEY;
  if (!key) throw new DataError("TAURIC_API_KEY is not set. Get a key at https://tauric.ai/signup.");
  return key;
}

async function get(path: string, query: Record<string, string>): Promise<BarsResponse> {
  const url = `${BASE_URL}${path}?${new URLSearchParams(query)}`;
  // A missing key is not a network hiccup: say so at once instead of retrying with waits.
  const key = apiKey();
  for (let attempt = 0; ; attempt++) {
    let response: Response;
    try {
      response = await dataFetch(url, { Authorization: `Bearer ${key}` });
    } catch (error) {
      if (error instanceof DataStalledError) throw new DataError(error.message);
      if (attempt < 2) {
        await sleep(1000 * 2 ** attempt);
        continue;
      }
      throw new DataError(`could not reach ${BASE_URL}: ${(error as Error).message}`);
    }
    if ((response.status === 429 || response.status >= 500) && attempt < 3) {
      const retryAfter = Number(response.headers.get("Retry-After"));
      await sleep(Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 1000 * 2 ** attempt);
      continue;
    }
    const body = (await response.json().catch(() => ({}))) as BarsResponse;
    if (!response.ok) {
      const detail = body.error?.message ?? response.statusText;
      if (response.status === 401) throw new DataError(`Tauric rejected the API key (401): ${detail}`);
      throw new DataError(`Tauric ${response.status} for ${path}: ${detail}`);
    }
    return body;
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Daily bars (split and dividend adjusted), oldest first, from `start` (inclusive) to `end` or the
 * latest session. Without `start`, one year. Tauric serves at most a year per request, so longer spans
 * are fetched a year at a time.
 */
async function dailyBars(symbol: string, start?: string, end?: string): Promise<Bar[]> {
  const path = `/v1/securities/${encodeURIComponent(symbol)}/history`;
  const byDate = new Map<string, Bar>();
  let cursor: string | undefined = end;
  for (let page = 0; page < 30; page++) {
    const query: Record<string, string> = { interval: "1d" };
    if (cursor) query.end = cursor;
    const body = await get(path, query);
    const rows = body.data ?? [];
    for (const row of rows) {
      if (start && row.date < start) continue;
      // A session still trading is not a finished bar: plans and grades use finished sessions only.
      if (row.session_complete === false) continue;
      byDate.set(row.date, {
        date: row.date,
        open: row.open,
        high: row.high,
        low: row.low,
        close: row.close,
        volume: row.volume ?? 0,
      });
    }
    const earliest = rows[0]?.date;
    const next = body.coverage?.continue_end ?? null;
    if (!start || !next || !earliest || earliest <= start) break;
    cursor = next;
  }
  return [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));
}

export const tauric: DailyBarsProvider = { name: "Tauric", dailyBars };
