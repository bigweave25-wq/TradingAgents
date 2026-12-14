import { MOONSHOT_NAME } from "../core/buckets.ts";
import { isTradingDay } from "../core/calendar.ts";
import { recipeId } from "../core/config.ts";
import type { Ledger } from "../core/db.ts";
import { moonshotFetch } from "../core/guard.ts";
import type { Genes, MoonshotSettings, Recipe } from "../core/types.ts";

/**
 * Mo, the moonshot scout. Each morning it reads which stocks Reddit is talking about (ApeWisdom's free
 * API: mentions across r/wallstreetbets, r/stocks and the like) and which are heavily sold short
 * (FINRA's free twice-monthly short-interest file: days to cover). The best-scored names become a
 * short list. A name only becomes an idea if its price agrees: the squeeze-breakout setup, a trend
 * breakout on a volume surge. Moonshots are small, kept in their own bucket, and never count toward
 * the money gate. Mo reads; it never trades.
 */
export const MO = { name: "mo", label: "Mo, Moonshots" } as const;

export interface Buzz {
  ticker: string;
  name: string;
  rank: number;
  mentions: number;
  mentions24hAgo: number;
}

export interface ShortInterest {
  symbol: string;
  shortShares: number;
  avgVolume: number;
  daysToCover: number;
  /** Change in shares short since the report before, in %. */
  changePct: number;
}

export interface MoonCandidate {
  symbol: string;
  score: number;
  /** Why it made the list, in words. */
  reasons: string[];
  buzz: Buzz | null;
  short: ShortInterest | null;
}

export interface MoonshotScan {
  at: string;
  /** Settlement date of the short-interest file used, or null if none could be read. */
  shortDate: string | null;
  candidates: MoonCandidate[];
  errors: string[];
}

type Fetcher = (url: string, headers?: Record<string, string>) => Promise<Response>;

const HEADERS = { "User-Agent": "paper-desk-moonshot-scout", Accept: "*/*" };
const TICKER = /^[A-Z]{1,5}$/;

/** The moonshot recipe: a trend breakout on a volume surge, long only, a wide stop and far targets. */
export function moonshotRecipe(settings: MoonshotSettings): Recipe {
  const genes: Genes = {
    setup: "squeeze-breakout",
    side: "long",
    trendFast: 10,
    trendSlow: 20,
    breakoutLookback: 20,
    nearExtremePct: 5,
    atrPeriod: 14,
    entryBufferAtr: 0.05,
    entryRangeAtr: 0.3,
    stopAtr: 1.5,
    target1R: 2,
    target2R: 4,
    minPrice: settings.minPrice,
    minAvgVolume: settings.minAvgVolume,
    volumeSurge: 1.5,
  };
  return {
    id: recipeId(MOONSHOT_NAME, genes),
    name: MOONSHOT_NAME,
    agent: MO.name,
    status: "champion",
    horizon: "day",
    description: "Reddit buzz or heavy short interest, confirmed by a breakout on a volume surge. High risk.",
    genes,
  };
}

/** ApeWisdom's list: `{ results: [{ ticker, name, rank, mentions, mentions_24h_ago }] }`. */
export function parseBuzz(body: unknown): Buzz[] {
  const results = (body as { results?: unknown })?.results;
  if (!Array.isArray(results)) return [];
  const out: Buzz[] = [];
  for (const r of results as Record<string, unknown>[]) {
    const ticker = String(r.ticker ?? "").toUpperCase();
    if (!TICKER.test(ticker)) continue;
    out.push({
      ticker,
      name: String(r.name ?? ""),
      rank: Number(r.rank) || 0,
      mentions: Number(r.mentions) || 0,
      mentions24hAgo: Number(r.mentions_24h_ago) || 0,
    });
  }
  return out;
}

/** FINRA's pipe-separated file: one row a security, with quoted fields and a header row. */
export function parseShortInterest(text: string): Map<string, ShortInterest> {
  const lines = text.split(/\r?\n/).filter((l) => l.trim());
  const out = new Map<string, ShortInterest>();
  const header = lines[0]?.split("|").map((h) => h.replace(/"/g, "").trim());
  if (!header) return out;
  const col = (name: string) => header.indexOf(name);
  const at = {
    symbol: col("symbolCode"),
    short: col("currentShortPositionQuantity"),
    volume: col("averageDailyVolumeQuantity"),
    days: col("daysToCoverQuantity"),
    change: col("changePercent"),
  };
  if (Object.values(at).some((i) => i < 0)) return out;
  for (const line of lines.slice(1)) {
    const f = line.split("|").map((x) => x.replace(/"/g, "").trim());
    const symbol = (f[at.symbol] ?? "").toUpperCase();
    if (!TICKER.test(symbol)) continue;
    out.set(symbol, {
      symbol,
      shortShares: Number(f[at.short]) || 0,
      avgVolume: Number(f[at.volume]) || 0,
      daysToCover: Number(f[at.days]) || 0,
      changePct: Number(f[at.change]) || 0,
    });
  }
  return out;
}

/**
 * The settlement dates FINRA's last files are probably named for, newest first: the last trading day on
 * or before the 15th, and the last trading day of the month, for the past three months. Files appear
 * about eight trading days after their date, so dates in the last week are skipped.
 */
export function shortFileDates(today: string): string[] {
  const out: string[] = [];
  const cutoff = shift(today, -7);
  const [y0, m0] = today.split("-").map(Number) as [number, number];
  for (let back = 0; back < 3; back++) {
    const d = new Date(Date.UTC(y0, m0 - 1 - back, 1));
    const y = d.getUTCFullYear();
    const m = d.getUTCMonth() + 1;
    const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
    for (const day of [lastDay, 15]) {
      let date = iso(y, m, day);
      while (!isTradingDay(date)) date = shift(date, -1);
      if (date <= cutoff && !out.includes(date)) out.push(date);
    }
  }
  return out.sort().reverse();
}

/** Scores and ranks the names worth a look. The watch list's own symbols are left to the core scan. */
export function rankCandidates(
  buzz: readonly Buzz[],
  shorts: ReadonlyMap<string, ShortInterest>,
  settings: MoonshotSettings,
  exclude: ReadonlySet<string> = new Set(),
): MoonCandidate[] {
  const out = new Map<string, MoonCandidate>();
  for (const b of buzz) {
    if (b.mentions < settings.minMentions || exclude.has(b.ticker)) continue;
    const short = shorts.get(b.ticker) ?? null;
    const rise = b.mentions24hAgo > 0 ? b.mentions / b.mentions24hAgo : 2;
    const reasons = [`${b.mentions} Reddit mentions in 24 hours (rank ${b.rank})`];
    if (b.mentions24hAgo > 0 && rise >= 1.5) reasons.push(`mentions up ${rise.toFixed(1)}x in a day`);
    let score = Math.log2(1 + b.mentions) + Math.min(rise, 5);
    if (short && short.daysToCover >= settings.minDaysToCover) {
      score += 3 + Math.min(short.daysToCover, 20) / 5;
      reasons.push(`${short.daysToCover.toFixed(1)} days to cover`);
    }
    out.set(b.ticker, { symbol: b.ticker, score, reasons, buzz: b, short });
  }
  // The most crowded shorts that trade enough, even with no buzz yet: four at most.
  const squeezes = [...shorts.values()]
    .filter(
      (s) =>
        s.daysToCover >= settings.minDaysToCover &&
        s.avgVolume >= settings.minAvgVolume &&
        !exclude.has(s.symbol) &&
        !out.has(s.symbol),
    )
    .sort((a, b) => b.daysToCover - a.daysToCover || a.symbol.localeCompare(b.symbol))
    .slice(0, 4);
  for (const s of squeezes) {
    out.set(s.symbol, {
      symbol: s.symbol,
      score: 3 + Math.min(s.daysToCover, 20) / 5,
      reasons: [
        `${s.daysToCover.toFixed(1)} days to cover`,
        ...(s.changePct >= 20 ? [`shares short up ${s.changePct.toFixed(0)}%`] : []),
      ],
      buzz: null,
      short: s,
    });
  }
  return [...out.values()]
    .sort((a, b) => b.score - a.score || a.symbol.localeCompare(b.symbol))
    .slice(0, settings.maxCandidates)
    .map((c) => ({ ...c, score: Math.round(c.score * 100) / 100 }));
}

/** Reads both sources and ranks the names. Either source can fail; the other still counts. */
export async function scoutMoonshots(
  settings: MoonshotSettings,
  opts: { today: string; exclude?: ReadonlySet<string>; fetcher?: Fetcher; ledger?: Ledger },
): Promise<MoonshotScan> {
  const get = opts.fetcher ?? moonshotFetch;
  const errors: string[] = [];
  let buzz: Buzz[] = [];
  try {
    const res = await get("https://apewisdom.io/api/v1.0/filter/all-stocks", HEADERS);
    if (!res.ok) throw new Error(`answered ${res.status}`);
    buzz = parseBuzz(await res.json());
  } catch (error) {
    errors.push(`Reddit buzz (ApeWisdom): ${(error as Error).message}`);
  }
  let shorts = new Map<string, ShortInterest>();
  let shortDate: string | null = null;
  for (const date of shortFileDates(opts.today)) {
    try {
      const res = await get(
        `https://cdn.finra.org/equity/otcmarket/biweekly/shrt${date.replace(/-/g, "")}.csv`,
        HEADERS,
      );
      if (!res.ok) continue;
      shorts = parseShortInterest(await res.text());
      if (shorts.size) {
        shortDate = date;
        break;
      }
    } catch (error) {
      errors.push(`short interest (FINRA): ${(error as Error).message}`);
      break;
    }
  }
  if (!shortDate && !errors.some((e) => e.startsWith("short interest")))
    errors.push("short interest (FINRA): no recent file found");
  const scan: MoonshotScan = {
    at: new Date().toISOString(),
    shortDate,
    candidates: rankCandidates(buzz, shorts, settings, opts.exclude),
    errors,
  };
  opts.ledger?.setState("moonshot:last", JSON.stringify(scan));
  return scan;
}

export function lastMoonshots(ledger: Ledger): MoonshotScan | null {
  const raw = ledger.getState("moonshot:last");
  if (!raw) return null;
  try {
    return JSON.parse(raw) as MoonshotScan;
  } catch {
    return null;
  }
}

function iso(y: number, m: number, d: number): string {
  return `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

function shift(date: string, days: number): string {
  const d = new Date(`${date}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}
