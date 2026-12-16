import { recipeId } from "../src/core/config.ts";
import type { Bar, DeskConfig, Genes, Recipe } from "../src/core/types.ts";
import type { DailyBarsProvider } from "../src/data/provider.ts";

export const CONFIG: DeskConfig = {
  timezone: "America/Denver",
  timezoneLabel: "MT",
  outBy: "13:45",
  account: { size: 10_000 },
  risk: {
    riskPerTradePct: 0.5,
    dailyStopPct: 1.5,
    weeklyStopPct: 3,
    maxAlertsPerDay: 3,
    maxOpenTrades: 2,
    maxPositionPct: 25,
    drawdownHaltPct: 8,
    minPrice: 5,
    minAvgVolume: 1_000_000,
    minRewardRisk: 2,
    minRewardToCost: 2,
    maxLossesPerDay: 2,
  },
  costs: { slippageBps: 0, commissionPerShare: 0 },
  watchlist: ["UP1", "UP2", "UP3", "UP4", "DOWN", "FLAT"],
};

export const GENES: Genes = {
  setup: "trend-extreme",
  side: "long",
  trendFast: 20,
  trendSlow: 50,
  breakoutLookback: 20,
  nearExtremePct: 3,
  atrPeriod: 14,
  entryBufferAtr: 0.05,
  entryRangeAtr: 0.1,
  stopAtr: 1,
  target1R: 2,
  target2R: 3,
  minPrice: 5,
  minAvgVolume: 1_000_000,
};

export function recipe(
  name: string,
  genes: Partial<Genes> = {},
  status: Recipe["status"] = "champion",
): Recipe {
  const g = { ...GENES, ...genes };
  return { id: recipeId(name, g), name, agent: "rico", status, horizon: "day", description: "", genes: g };
}

export const bar = (
  date: string,
  open: number,
  high: number,
  low: number,
  close: number,
  volume = 2e6,
): Bar => ({
  date,
  open,
  high,
  low,
  close,
  volume,
});

/** n weekday bars ending on or before 2024-06-28, closes following `close(i)`, each with a 2-point range. */
export function series(n: number, close: (i: number) => number, firstDate = "2024-01-01"): Bar[] {
  const out: Bar[] = [];
  const d = new Date(`${firstDate}T12:00:00Z`);
  while (out.length < n) {
    const day = d.getUTCDay();
    if (day !== 0 && day !== 6) {
      const c = close(out.length);
      out.push(bar(d.toISOString().slice(0, 10), c - 0.2, c + 1, c - 1, c));
    }
    d.setUTCDate(d.getUTCDate() + 1);
  }
  return out;
}

/** A data feed from fixed bars, for tests. */
export function fakeProvider(data: Map<string, Bar[]>): DailyBarsProvider {
  return {
    name: "fake",
    async dailyBars(symbol, start, end) {
      const bars = data.get(symbol);
      if (!bars) throw new (await import("../src/data/provider.ts")).DataError(`no data for ${symbol}`);
      return bars.filter((b) => (!start || b.date >= start) && (!end || b.date <= end));
    },
  };
}

/** A Telegram bot call's fields: from the URL for a GET or a photo, from the form body for a text message. */
export function botParams(url: string | URL, init?: { body?: unknown }): URLSearchParams {
  const params = new URLSearchParams(new URL(url).search);
  if (typeof init?.body === "string") for (const [k, v] of new URLSearchParams(init.body)) params.set(k, v);
  return params;
}
