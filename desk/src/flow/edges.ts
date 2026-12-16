// What can tip the top pick between ideas that already passed every check: a small float, fresh news,
// heavy relative volume, and (for longs, on a strong day) a stock in one of the leading sectors. Each
// adds a little to the trade score used to rank the top pick; none adds an idea, a trade or risk. Every
// lookup is free: Alpaca's news (data host), Alpha Vantage's company overview (free key, cached 30 days)
// and the sector ETFs' daily bars. Any lookup that fails just leaves that edge out.

import type { Ledger } from "../core/db.ts";
import type { Bar, Side } from "../core/types.ts";

export const EDGE = {
  /** Shares in the float at or under this count as a small float. */
  smallFloat: 50_000_000,
  /** Today's volume at least this many times its 20-day average. */
  heavyVolume: 2,
  /** News this many hours old or newer is fresh. */
  newsHours: 24,
  /** Added to the trade score for each edge, out of 10. */
  boost: 0.5,
  /** Overviews are kept this many days. */
  overviewDays: 30,
} as const;

/** Alpha Vantage sector names to the SPDR sector ETFs. */
export const SECTOR_ETF: Readonly<Record<string, string>> = {
  TECHNOLOGY: "XLK",
  HEALTHCARE: "XLV",
  "FINANCIAL SERVICES": "XLF",
  "CONSUMER CYCLICAL": "XLY",
  "CONSUMER DEFENSIVE": "XLP",
  INDUSTRIALS: "XLI",
  ENERGY: "XLE",
  "BASIC MATERIALS": "XLB",
  "REAL ESTATE": "XLRE",
  UTILITIES: "XLU",
  "COMMUNICATION SERVICES": "XLC",
};
export const SECTOR_ETFS = [...new Set(Object.values(SECTOR_ETF))];

export interface Overview {
  floatShares: number | null;
  sector: string | null;
  fetchedOn: string;
}

export interface SectorBoard {
  /** ETF to its 5-session % change, strongest first. */
  ranked: [string, number][];
  /** Sector ETFs above their 20-day average. */
  above20: number;
  total: number;
  /** A strong day: most sectors above their 20-day average and SPY above its own. */
  strong: boolean;
}

const sma = (xs: readonly number[], n: number) =>
  xs.length >= n ? xs.slice(-n).reduce((a, b) => a + b, 0) / n : null;

/** Sector strength from the ETFs' daily bars (and SPY's, for the strong-day test). */
export function sectorBoard(
  bars: ReadonlyMap<string, readonly Bar[]>,
  spy: readonly Bar[] | null,
): SectorBoard | null {
  const ranked: [string, number][] = [];
  let above20 = 0;
  for (const etf of SECTOR_ETFS) {
    const b = bars.get(etf);
    if (!b || b.length < 21) continue;
    const closes = b.map((x) => x.close);
    const last = closes.at(-1) as number;
    const before = closes.at(-6) as number;
    ranked.push([etf, Math.round((last / before - 1) * 1000) / 10]);
    const avg = sma(closes, 20);
    if (avg !== null && last > avg) above20++;
  }
  if (ranked.length < 5) return null;
  ranked.sort((a, b) => b[1] - a[1]);
  const spyCloses = (spy ?? []).map((x) => x.close);
  const spyAvg = sma(spyCloses, 20);
  const spyUp = spyAvg !== null && (spyCloses.at(-1) as number) > spyAvg;
  return { ranked, above20, total: ranked.length, strong: spyUp && above20 / ranked.length >= 0.6 };
}

export function sectorLine(board: SectorBoard): string {
  const fmt = ([etf, pct]: [string, number]) => `${etf} ${pct >= 0 ? "+" : ""}${pct.toFixed(1)}%`;
  return `SECTORS (5 days): leading ${board.ranked.slice(0, 3).map(fmt).join(", ")}; lagging ${board.ranked
    .slice(-2)
    .map(fmt)
    .join(
      ", ",
    )}. ${board.above20} of ${board.total} above their 20-day average${board.strong ? ": a strong day, longs lean to the leaders" : ""}.`;
}

export interface EdgeInput {
  side: Side;
  /** Last daily volume and its 20-day average before it. */
  volume: number | null;
  avgVolume: number | null;
  overview: Overview | null;
  /** Headlines in the last EDGE.newsHours. */
  freshNews: number;
}

export interface Edges {
  boost: number;
  /** Plain reasons, e.g. "small float (22M shares)". */
  why: string[];
}

/** The edges one idea has, and what they add to its top-pick ranking. */
export function edgesOf(x: EdgeInput, board: SectorBoard | null): Edges {
  const why: string[] = [];
  const f = x.overview?.floatShares;
  if (f != null && f > 0 && f <= EDGE.smallFloat) why.push(`small float (${Math.round(f / 1e6)}M shares)`);
  if (x.freshNews > 0)
    why.push(`fresh news (${x.freshNews} headline${x.freshNews === 1 ? "" : "s"} in a day)`);
  if (x.volume && x.avgVolume && x.volume / x.avgVolume >= EDGE.heavyVolume)
    why.push(`${(x.volume / x.avgVolume).toFixed(1)}x its usual volume`);
  const etf = x.overview?.sector ? SECTOR_ETF[x.overview.sector.toUpperCase()] : undefined;
  if (board?.strong && x.side === "long" && etf && board.ranked.slice(0, 3).some(([e]) => e === etf))
    why.push(`in a leading sector (${etf}) on a strong day`);
  return { boost: why.length * EDGE.boost, why };
}

// --- Lookups, each cached or cheap. ---

const overviewKey = (symbol: string) => `overview:${symbol}`;

export function cachedOverview(ledger: Ledger, symbol: string, today: string): Overview | null {
  try {
    const raw = ledger.getState(overviewKey(symbol));
    if (!raw) return null;
    const o = JSON.parse(raw) as Overview;
    const age = (Date.parse(`${today}T12:00:00Z`) - Date.parse(`${o.fetchedOn}T12:00:00Z`)) / 86_400_000;
    return age <= EDGE.overviewDays ? o : null;
  } catch {
    return null;
  }
}

/** A company's float and sector from Alpha Vantage, cached. Null without a key or on any failure. */
export async function overviewOf(
  ledger: Ledger,
  symbol: string,
  today: string,
  key: string | undefined,
  get: (url: string) => Promise<Response>,
): Promise<Overview | null> {
  const cached = cachedOverview(ledger, symbol, today);
  if (cached || !key) return cached;
  try {
    const res = await get(
      `https://www.alphavantage.co/query?function=OVERVIEW&symbol=${encodeURIComponent(symbol)}&apikey=${encodeURIComponent(key)}`,
    );
    if (!res.ok) return null;
    const body = (await res.json()) as Record<string, string | undefined>;
    // A rate-limit or error answer has no Symbol: don't cache it.
    if (!body.Symbol) return null;
    const n = Number(body.SharesFloat);
    const o: Overview = {
      floatShares: Number.isFinite(n) && n > 0 ? n : null,
      sector: body.Sector && body.Sector !== "None" ? body.Sector : null,
      fetchedOn: today,
    };
    ledger.setState(overviewKey(symbol), JSON.stringify(o));
    return o;
  } catch {
    return null;
  }
}

/** Headlines about a symbol in the last EDGE.newsHours, from Alpaca's free news feed. 0 on any failure. */
export async function freshNewsCount(
  symbol: string,
  now: Date,
  get: (url: string) => Promise<Response>,
): Promise<number> {
  try {
    const start = new Date(now.getTime() - EDGE.newsHours * 3_600_000).toISOString();
    const q = new URLSearchParams({ symbols: symbol, start, limit: "10", sort: "desc" });
    const res = await get(`https://data.alpaca.markets/v1beta1/news?${q}`);
    if (!res.ok) return 0;
    const body = (await res.json()) as { news?: unknown[] };
    return body.news?.length ?? 0;
  } catch {
    return 0;
  }
}
