import { completedBars, newYorkNow } from "../core/clock.ts";
import type { Ledger } from "../core/db.ts";
import type { Bar, DeskConfig } from "../core/types.ts";
import type { BatchDailyBars } from "../data/alpacaDaily.ts";
import { type DailyBarsProvider, DataError } from "../data/provider.ts";
import { liquidStocks } from "../data/universe.ts";
import { shiftDays } from "./backtest.ts";
import { LAB, LAB_LARGE, type LabGroup, type Market, regimeLookup, regimeMap } from "./lab.ts";
import { addMonths } from "./walkforward.ts";

/** Small caps tested: the most traded stocks between these prices, from today's scan list. */
const SMALL = { minPrice: 5, maxPrice: 20, count: 40 } as const;

async function load(
  provider: DailyBarsProvider,
  symbols: readonly string[],
  start: string,
  now: Date,
  log: (l: string) => void,
): Promise<Map<string, Bar[]>> {
  const out = new Map<string, Bar[]>();
  for (const symbol of symbols) {
    try {
      const bars = completedBars(await provider.dailyBars(symbol, start), now);
      if (bars.length > 60) out.set(symbol, bars);
    } catch (error) {
      if (!(error instanceof DataError)) throw error;
      log(`  ${symbol}: skipped (${error.message})`);
    }
  }
  return out;
}

/** The first date a rule could trade: once the history has a year of warm-up. */
function firstTradeable(series: ReadonlyMap<string, readonly Bar[]>, floor: string): string {
  const starts = [...series.values()].map((b) => b[Math.min(260, b.length - 1)]?.date ?? floor).sort();
  const median = starts[Math.floor(starts.length / 2)] ?? floor;
  return median > floor ? median : floor;
}

function group(
  market: Market,
  series: Map<string, Bar[]>,
  spy: readonly Bar[],
  regimeBars: readonly Bar[],
  floor: string,
  config: DeskConfig,
  firstTestYears: number,
): LabGroup | null {
  if (series.size === 0) return null;
  const from = firstTradeable(series, floor);
  const to =
    [...series.values()]
      .map((b) => b.at(-1)?.date ?? "")
      .sort()
      .at(-1) ?? from;
  const testFrom = addMonths(from, Math.round(firstTestYears * 12));
  if (testFrom >= to) return null;
  return {
    market,
    series,
    from,
    to,
    testFrom,
    config,
    spy,
    regimeOf: regimeLookup(regimeMap(regimeBars)),
    calendar: regimeBars.map((b) => b.date),
  };
}

/**
 * Prices for the lab's three markets: large caps and ETFs as far back as the data goes; small caps for
 * the last LAB.smallYears only (free data leaves out delisted stocks, so older small-cap results would
 * flatter); crypto pairs as far back as Alpaca's crypto feed goes.
 */
export async function labGroups(opts: {
  provider: DailyBarsProvider;
  batch: BatchDailyBars | null;
  ledger: Ledger;
  config: DeskConfig;
  now?: Date;
  log?: (line: string) => void;
}): Promise<LabGroup[]> {
  const { provider, config } = opts;
  const now = opts.now ?? new Date();
  const log = opts.log ?? (() => {});
  const today = newYorkNow(now).date;
  const warm = shiftDays(LAB.stocksFrom, -400);
  const spy = (await load(provider, ["SPY"], warm, now, log)).get("SPY");
  if (!spy) {
    log("No SPY prices: the lab needs them for market conditions and the buy-and-hold test.");
    return [];
  }
  const groups: LabGroup[] = [];

  const largeSymbols = [...new Set([...config.watchlist, ...LAB_LARGE])].filter((s) => !s.includes("/"));
  log(`Loading ${largeSymbols.length} large caps and ETFs from ${LAB.stocksFrom}...`);
  const large = await load(provider, largeSymbols, warm, now, log);
  const g1 = group("large", large, spy, spy, LAB.stocksFrom, config, LAB.firstTestYears);
  if (g1) groups.push(g1);

  // Small caps: the most traded $5-$20 stocks in today's scan list. Today's list: survivorship applies,
  // which is why only recent years are tested.
  let saved: string[] = [];
  try {
    saved = JSON.parse(opts.ledger.getState("universe:last") ?? "[]") as string[];
  } catch {
    saved = [];
  }
  if (opts.batch && saved.length) {
    const picks = await liquidStocks(opts.batch, saved, {
      minPrice: SMALL.minPrice,
      minAvgVolume: config.risk.minAvgVolume,
      max: saved.length,
      now,
    });
    const small = picks
      .filter((p) => p.close <= SMALL.maxPrice && !large.has(p.symbol))
      .slice(0, SMALL.count)
      .map((p) => p.symbol);
    const smallFrom = shiftDays(today, -Math.round(LAB.smallYears * 365.25));
    log(`Loading ${small.length} small caps from ${smallFrom} (recent years only)...`);
    const series = await load(provider, small, shiftDays(smallFrom, -400), now, log);
    for (const [s, bars] of series)
      series.set(
        s,
        bars.filter((b) => b.date >= shiftDays(smallFrom, -400)),
      );
    const g2 = group("small", series, spy, spy, smallFrom, config, 1);
    if (g2) groups.push({ ...g2, from: [smallFrom, g2.from].sort()[1] as string });
  } else
    log(
      "Small caps skipped: they need the Alpaca keys and a saved scan list (after the first all-stocks scan).",
    );

  const pairs = config.crypto?.symbols ?? [];
  if (pairs.length) {
    log(`Loading ${pairs.length} crypto pairs from ${LAB.cryptoFrom}...`);
    const crypto = await load(provider, pairs, shiftDays(LAB.cryptoFrom, -400), now, log);
    const btc = crypto.get("BTC/USD");
    if (btc) {
      // Crypto trades in fractions: a big paper account keeps whole-share sizing out of the way. Only
      // ratios are read (R and daily return), so the size does not change any result.
      const cryptoConfig: DeskConfig = {
        ...config,
        account: { size: 50_000_000 },
        risk: { ...config.risk, minPrice: 0, minAvgVolume: 0 },
      };
      const g3 = group("crypto", crypto, spy, btc, LAB.cryptoFrom, cryptoConfig, LAB.firstTestYears);
      if (g3) groups.push(g3);
    } else log("Crypto skipped: no bitcoin prices for market conditions.");
  }
  return groups;
}
