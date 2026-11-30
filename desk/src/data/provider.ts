import type { Bar } from "../core/types.ts";

export class DataError extends Error {}

/** A source of daily bars. Tauric now; Alpaca joins in step 4 with minute bars. */
export interface DailyBarsProvider {
  name: string;
  /** Finished daily bars, oldest first, split and dividend adjusted, from `start` to `end` or the latest. */
  dailyBars(symbol: string, start?: string, end?: string): Promise<Bar[]>;
}
