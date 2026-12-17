import { newYorkNow } from "../core/clock.ts";
import type { Ledger } from "../core/db.ts";
import { universeFetch } from "../core/guard.ts";
import type { DeskConfig } from "../core/types.ts";
import type { BatchDailyBars } from "./alpacaDaily.ts";
import { DataError } from "./provider.ts";

export const DIRECTORY_URL = "https://www.nasdaqtrader.com/dynamic/SymDir/nasdaqtraded.txt";

/** Names that are not plain shares or ETFs: warrants, rights, units, preferreds and notes. */
const NOT_SHARES = /\b(warrants?|rights?|units?|preferred|notes? due|debentures?|subordinated)\b/i;

/**
 * Every US-listed stock and ETF in Nasdaq Trader's symbol directory (pipe-separated, one header line,
 * a "File Creation Time" line at the end): traded, not a test issue, a plain ticker of 1 to 5 letters.
 */
export function parseDirectory(text: string): string[] {
  const lines = text.split(/\r?\n/).filter((l) => l.includes("|"));
  const header = (lines.shift() ?? "").split("|").map((h) => h.trim());
  const col = (name: string) => header.indexOf(name);
  const [traded, symbol, name, test] = [
    col("Nasdaq Traded"),
    col("Symbol"),
    col("Security Name"),
    col("Test Issue"),
  ];
  if (symbol < 0) throw new DataError("the symbol directory has no Symbol column");
  const out = new Set<string>();
  for (const line of lines) {
    const f = line.split("|");
    const s = (f[symbol] ?? "").trim();
    if (!/^[A-Z]{1,5}$/.test(s)) continue;
    if (traded >= 0 && f[traded]?.trim() !== "Y") continue;
    if (test >= 0 && f[test]?.trim() === "Y") continue;
    if (name >= 0 && NOT_SHARES.test(f[name] ?? "")) continue;
    out.add(s);
  }
  return [...out].sort();
}

/** Cash-like and T-bill funds range a few hundredths of a percent a day; a stock is rarely under 0.5%. */
export const DEFAULT_MIN_RANGE_PCT = 0.4;

/** The average of (high - low) / close over the bars, in percent. */
export function averageRangePct(bars: readonly { high: number; low: number; close: number }[]): number {
  const ranges = bars.filter((b) => b.close > 0).map((b) => ((b.high - b.low) / b.close) * 100);
  return ranges.length ? ranges.reduce((a, b) => a + b, 0) / ranges.length : 0;
}

export interface LiquidPick {
  symbol: string;
  close: number;
  avgVolume: number;
  dollarVolume: number;
}

/**
 * The liquid ones: last close at least `minPrice` and average volume over the last 20 sessions at
 * least `minAvgVolume` (the Risk Desk's own floors), and an average daily range of at least
 * `minRangePct` (so cash-like funds drop out), most traded in dollars first, at most `max`.
 */
export async function liquidStocks(
  data: BatchDailyBars,
  candidates: readonly string[],
  opts: { minPrice: number; minAvgVolume: number; max: number; now: Date; minRangePct?: number | undefined },
): Promise<LiquidPick[]> {
  const start = new Date(opts.now.getTime() - 40 * 86_400_000).toISOString().slice(0, 10);
  await data.prefetch(candidates, start);
  const picks: LiquidPick[] = [];
  for (const symbol of candidates) {
    let bars: Awaited<ReturnType<BatchDailyBars["dailyBars"]>>;
    try {
      bars = (await data.dailyBars(symbol, start)).slice(-20);
    } catch {
      continue;
    }
    const last = bars.at(-1);
    if (!last || bars.length < 10) continue;
    const avgVolume = bars.reduce((sum, b) => sum + b.volume, 0) / bars.length;
    if (last.close < opts.minPrice || avgVolume < opts.minAvgVolume) continue;
    if (averageRangePct(bars) < (opts.minRangePct ?? DEFAULT_MIN_RANGE_PCT)) continue;
    picks.push({ symbol, close: last.close, avgVolume, dollarVolume: avgVolume * last.close });
  }
  return picks.sort((a, b) => b.dollarVolume - a.dollarVolume).slice(0, opts.max);
}

/**
 * The symbols to scan: the watch list, plus every liquid US stock when `universe.allStocks` is on.
 * The list is worked out once a New York day and kept in the ledger, so the 15-minute scans reuse it.
 * When the directory or the prices can't be read, the last good list stands in, then the watch list.
 */
export async function scanSymbols(
  ledger: Ledger,
  config: DeskConfig,
  data: BatchDailyBars | null,
  opts: { now?: Date; directory?: () => Promise<string> } = {},
): Promise<{ symbols: string[]; note: string }> {
  const watch = config.watchlist;
  const u = config.universe;
  if (!u?.allStocks) return { symbols: watch, note: `watch list only (${watch.length} symbols)` };
  if (!data) return { symbols: watch, note: "watch list only: all-stocks scan needs the Alpaca keys" };
  const now = opts.now ?? new Date();
  const key = `universe:${newYorkNow(now).date}`;
  const standIns = new Set(Object.keys(config.futures?.standIns ?? {}));
  const merge = (list: readonly string[]) =>
    [...new Set([...watch, ...list])].filter((s) => watch.includes(s) || !standIns.has(s));
  const saved = ledger.getState(key);
  if (saved) {
    const list = JSON.parse(saved) as string[];
    return { symbols: merge(list), note: `${list.length} liquid US stocks and ETFs` };
  }
  try {
    const text = opts.directory
      ? await opts.directory()
      : await universeFetch(DIRECTORY_URL).then((r) => {
          if (!r.ok) throw new DataError(`the symbol directory answered ${r.status}`);
          return r.text();
        });
    const listed = parseDirectory(text);
    if (listed.length < 1000)
      throw new DataError(`the symbol directory listed only ${listed.length} symbols`);
    const picks = await liquidStocks(data, listed, {
      minPrice: config.risk.minPrice,
      minAvgVolume: config.risk.minAvgVolume,
      max: u.maxSymbols,
      now,
      minRangePct: u.minRangePct,
    });
    if (picks.length === 0) throw new DataError("no listed stock cleared the price and volume floors");
    const list = picks.map((p) => p.symbol);
    ledger.setState(key, JSON.stringify(list));
    ledger.setState("universe:last", JSON.stringify(list));
    return {
      symbols: merge(list),
      note: `${list.length} liquid US stocks and ETFs, of ${listed.length} listed`,
    };
  } catch (error) {
    if (!(error instanceof DataError) && !(error instanceof TypeError)) throw error;
    const last = ledger.getState("universe:last");
    if (last) {
      const list = JSON.parse(last) as string[];
      return {
        symbols: merge(list),
        note: `${list.length} stocks from the last good list (${error.message})`,
      };
    }
    return { symbols: watch, note: `watch list only: ${error.message}` };
  }
}
