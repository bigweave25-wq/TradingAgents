// Shared types for the day trading scanner.

/** One daily bar: open, high, low, close and volume for a session. */
export interface Bar {
  date: string; // YYYY-MM-DD
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export type Side = "long" | "short";

/** Everything the scanner, the journal and the backtest are tuned by. Set any of it in watchlist.json. */
export interface Settings {
  /** Skip stocks below this price. */
  minPrice: number;
  /** Skip stocks whose 20-day average volume is below this many shares. */
  minAvgVolume: number;
  /** Bars in the Average True Range (ATR), the measure of a normal day's move. */
  atrPeriod: number;
  /** Fast and slow simple moving averages that define the trend. */
  trendFast: number;
  trendSlow: number;
  /** Look back this many days for the high (long) or low (short) to break. */
  breakoutLookback: number;
  /** The last close must be within this % of that high or low. */
  nearExtremePct: number;
  /** Entry sits this many ATRs beyond yesterday's high (long) or low (short). */
  entryBufferAtr: number;
  /** Stop loss sits this many ATRs from the entry. */
  stopAtr: number;
  /** Target sits this many times the stop distance from the entry (reward to risk). */
  targetR: number;
  /** Which directions to look for. */
  sides: Side[];
  /** At most this many alerts a morning, strongest first. */
  maxAlerts: number;
  /** Paper account used to size positions. */
  accountSize: number;
  /** % of the account risked per trade (entry to stop). */
  riskPerTradePct: number;
  /** Slippage charged on market fills (entry and stop/close exits), in basis points. */
  slippageBps: number;
  /** Commission per share, charged on entry and exit. */
  commissionPerShare: number;
}

export const DEFAULT_SETTINGS: Settings = {
  minPrice: 5,
  minAvgVolume: 1_000_000,
  atrPeriod: 14,
  trendFast: 20,
  trendSlow: 50,
  breakoutLookback: 20,
  nearExtremePct: 3,
  entryBufferAtr: 0.05,
  stopAtr: 0.5,
  targetR: 2,
  sides: ["long", "short"],
  maxAlerts: 5,
  accountSize: 100_000,
  riskPerTradePct: 0.5,
  slippageBps: 5,
  commissionPerShare: 0,
};

export interface Watchlist {
  symbols: string[];
  settings?: Partial<Settings>;
}

/** A trade plan for the next session. */
export interface Alert {
  id: string;
  createdAt: string; // ISO time the scan ran
  symbol: string;
  side: Side;
  setup: string;
  /** The last completed session the plan was drawn from; the trade is for the next session. */
  basedOn: string;
  entry: number;
  stop: number;
  target: number;
  atr: number;
  lastClose: number;
  /** How strong the setup is; higher is stronger. Used to rank alerts. */
  score: number;
  shares: number;
  reason: string;
}

export type OutcomeStatus =
  | "no_fill" // price never reached the entry
  | "gap_skip" // opened beyond the target, so the plan no longer made sense
  | "target" // hit the target
  | "stop" // hit the stop loss
  | "close"; // neither: flat at the close, as a day trade

export interface Outcome {
  tradeDate: string;
  status: OutcomeStatus;
  fill: number | null;
  exit: number | null;
  /** Result in multiples of the planned risk (entry to stop), after costs. 0 when not filled. */
  r: number;
  /** Paper profit or loss in dollars, after costs. */
  pnl: number;
}

export interface JournalEntry {
  alert: Alert;
  outcome: Outcome | null;
}
