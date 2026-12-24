// The desk's shared vocabulary. Part 2 of blueprint.md (the bot league and the voting council) builds on
// these same shapes: a recipe is a bot's genes, a proposal is a ticket, and a verdict is a vote or veto.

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

/** The settings that define one strategy. Changing any gene makes a different recipe with a new id. */
export interface Genes {
  /** Name of a setup in the setup library (engine/setups.ts). */
  setup: string;
  side: Side;
  trendFast: number;
  trendSlow: number;
  breakoutLookback: number;
  /** The last close must be within this % of the lookback high (long) or low (short). */
  nearExtremePct: number;
  atrPeriod: number;
  /** The entry range starts this many ATRs past yesterday's high (long) or low (short)... */
  entryBufferAtr: number;
  /** ...and is this many ATRs wide. Past it, the alert expires: no chasing. */
  entryRangeAtr: number;
  /** Stop distance below (long) or above (short) the start of the entry range, in ATRs. */
  stopAtr: number;
  /** First target, half the position, in multiples of the risk from the far end of the entry range. */
  target1R: number;
  /** Second target, the rest. */
  target2R: number;
  minPrice: number;
  minAvgVolume: number;
  /**
   * "range" (the default): enter in a range set from yesterday's high or low. "open": enter at the open,
   * whatever it is, with the stop and targets measured from the open in ATRs (the briefing routine's
   * rule). An open-anchored plan's levels are drawn from yesterday's close and move with the open.
   */
  anchor?: "range" | "open" | "pullback";
  /**
   * How the trade exits (default "targets": half at target 1, half at target 2). "time": no targets,
   * out at the close of the last session of the hold (a time stop). "trail": no targets; on a multi-day
   * hold the stop follows the best close by the planned risk. The stop always stands. Graded only for now.
   */
  exit?: "targets" | "time" | "trail";
  /**
   * Multi-day holds: once a session has gone this many R your way, the stop moves to the entry from the
   * next session on (a break-even stop). Within one day the order is unknown, so it never acts the same day.
   */
  breakEvenR?: number;
  /**
   * Half size when the stock opens inside the entry range, past its near end (a gapper): half the risk,
   * half the R. An open past the far end still skips the trade.
   */
  gapHalf?: true;
  /** Strategy-library settings (lab/library.ts), by name, e.g. { rsiBelow: 10 }. */
  params?: Record<string, number>;
  /** A team-up (lab/library.ts): library strategies that must all fire on the same stock and side. */
  team?: string[];
  /** squeeze-breakout only: the last day's volume over the 20 days before it (default 1.5). */
  volumeSurge?: number;
  /**
   * Sessions the trade may be held, from the entry session (default 1: a day trade, flat by the out-by
   * time). 2, 3 or 5 make it a swing trade, flat at the close of the last session. Graded only for now:
   * a swing recipe is never promoted to send alerts (lab/league.ts).
   */
  holdDays?: number;
  /** setup "custom" only: a rule you wrote in plain English, checked and turned into this form (engine/customRule.ts). */
  rule?: CustomRule;
}

/** A price series a custom rule can read. */
export type RuleSeries = "open" | "high" | "low" | "close" | "volume";

/**
 * One number a custom rule compares, on the bar `ago` sessions before the last (0: the last bar).
 * highest / lowest read the n bars before that bar, not the bar itself: "a new 20-day high" compares
 * the close with the highest high of the 20 days before.
 */
export type RuleExpr =
  | { kind: "value"; of: RuleSeries; ago?: number }
  | { kind: "sma" | "ema" | "highest" | "lowest"; of: RuleSeries; n: number; ago?: number }
  | { kind: "rsi" | "atr" | "change"; n: number; ago?: number }
  | { kind: "number"; value: number };

/** left is above (or below) right, times `times` (default 1): "volume above 2 x its 20-day average". */
export interface RuleCondition {
  left: RuleExpr;
  op: "above" | "below";
  right: RuleExpr;
  times?: number;
}

/** A rule written in plain English and checked: every condition must hold on the last bar. */
export interface CustomRule {
  conditions: RuleCondition[];
}

export type RecipeStatus = "champion" | "challenger" | "retired";

/** A strategy as a config file. Only champions send alerts; challengers are graded beside them. */
export interface Recipe {
  /** `name@hash`, where the hash is of the genes: a changed gene is a new recipe in the trial ledger. */
  id: string;
  name: string;
  /** The agent whose playbook this is. */
  agent: string;
  status: RecipeStatus;
  horizon: "day";
  description: string;
  genes: Genes;
  parent?: string;
  /** A School variant: the one change the Doctor named for its parent, and the last date it saw. */
  school?: { change: string; diagnosedTo: string; bredAt: string };
}

/** A trade idea from a scout, before any check. Every proposal is logged, taken or not. */
export interface Proposal {
  id: string;
  runId: string;
  recipeId: string;
  agent: string;
  symbol: string;
  side: Side;
  /** The last finished session the plan was drawn from; the trade is for the next session. */
  basedOn: string;
  entryLow: number;
  entryHigh: number;
  stop: number;
  target1: number;
  target2: number;
  atr: number;
  lastClose: number;
  avgVolume: number;
  /** Strength of the setup; ranks proposals. */
  score: number;
  why: string;
  /**
   * "open": the levels are drawn from yesterday's close and shift with the next open. "pullback": a
   * buy limit below (a short's sell limit above) yesterday's close; it fills only if price comes back to it.
   */
  anchor?: "open" | "pullback";
  /** "time" or "trail": no targets (see Genes.exit). */
  exit?: "time" | "trail";
  /** See Genes.breakEvenR. */
  breakEvenR?: number;
  /** See Genes.gapHalf. */
  gapHalf?: true;
}

export type VerdictKind = "approve" | "veto" | "comment";

/** One agent's or desk's ruling on a proposal. Vetoes cannot be outvoted. */
export interface Verdict {
  proposalId: string;
  by: string;
  kind: VerdictKind;
  reason: string;
}

export interface Alert {
  id: string;
  proposalId: string;
  shares: number;
  riskDollars: number;
  /** Out-by time, local to the desk's time zone, e.g. "13:45". */
  outBy: string;
  text: string;
  createdAt: string;
}

export type OutcomeStatus =
  | "no_fill" // price never reached the entry range
  | "expired" // opened past the entry range, so the alert expired
  | "stop" // stopped out
  | "target1" // half at target 1, rest out at the close (or stop in the worst case)
  | "target2" // both targets hit
  | "close"; // neither: flat by the out-by time

export type GradeOrder = "worst" | "best";

export interface Outcome {
  proposalId: string;
  order: GradeOrder;
  tradeDate: string;
  status: OutcomeStatus;
  fill: number | null;
  /** Average exit price across both halves. */
  exit: number | null;
  /** Result in multiples of the planned risk, after costs. 0 when not filled. */
  r: number;
  /** Paper profit or loss in dollars, after costs, for the size the Risk Desk gave. */
  pnl: number;
  /**
   * The trade autopsy, in R from the fill, on the bars it was held (daily bars: the order within a day
   * is unknown, so the best price may have come after the stop). mfeR: the furthest it went your way.
   * maeR: the furthest it went against you, up to the exit. Absent on older grades.
   */
  mfeR?: number | null;
  maeR?: number | null;
}

export interface RiskLimits {
  riskPerTradePct: number;
  dailyStopPct: number;
  weeklyStopPct: number;
  maxAlertsPerDay: number;
  maxOpenTrades: number;
  /**
   * Day trades (morning plans and intraday ideas) open at once: alerted today and not yet finished.
   * Missing means DEFAULT_MAX_OPEN_DAY_TRADES (2, blueprint.md). Moonshots keep their own budget.
   */
  maxOpenDayTrades?: number;
  /** Linked trades (risk/linked.ts): refuse a new trade that moves this closely with an open one (default 0.8). */
  maxCorrelation?: number;
  maxPositionPct: number;
  drawdownHaltPct: number;
  minPrice: number;
  minAvgVolume: number;
  /** Target 1 must be at least this many times the stop distance. */
  minRewardRisk: number;
  /** Target 1's reward must be at least this many times the round-trip cost. */
  minRewardToCost: number;
  /** The stop must be at least this percent of the entry price away, or the cost eats the risk. Default 0.3. */
  minStopPct?: number;
  maxLossesPerDay: number;
}

export interface DeskConfig {
  /** The desk's clock: alerts show times here. US stocks still trade on New York hours. */
  timezone: string;
  /** Fed, CPI and jobs-report sessions (data/econ.ts): "halve" (the default), "skip" or "off" for each. */
  econGuard?: Partial<Record<"fomc" | "cpi" | "jobs", "halve" | "skip" | "off">>;
  /** Feature freeze (flow/freeze.ts): fixes only until this many on-time trading days since `since`. */
  freeze?: { since: string; onTimeDays?: number };
  /**
   * Auto-take (notify/autoTake.ts): an alert you don't answer counts as taken on paper, so its exit
   * cues and evening card go without a tap. Pass still leaves it out. Places no order. Off by default.
   */
  autoTake?: { enabled: boolean };
  /** How alerts name that time zone, e.g. "MT". */
  timezoneLabel: string;
  outBy: string;
  account: { size: number };
  risk: RiskLimits;
  /**
   * Trading costs for grading and backtests. `commissionMinPerOrder`: the broker's minimum per order in
   * dollars (engine/grade.ts Costs); a ticket pays it on up to four orders. Crypto pays none.
   */
  costs: {
    slippageBps: number;
    commissionPerShare: number;
    borrowPctPerYear?: number;
    commissionMinPerOrder?: number;
  };
  watchlist: string[];
  /** How paper tickets are sized and how many settled trades the money gate needs. Optional. */
  execution?: ExecutionSettings;
  /** Hank's market-mood rule: no new champion longs while this symbol closes below its average. */
  regime?: { symbol: string; days: number };
  /** Ivan's case against, an AI second opinion on each alert. Runs only when ANTHROPIC_API_KEY is set. */
  caseAgainst?: { model: string };
  /**
   * The ten AI seats (agents/seats.ts): model, prices and a monthly cap. All off without
   * ANTHROPIC_API_KEY. Optional; defaults apply when absent.
   */
  ai?: AiSettings;
  /** SEC filings for alerted stocks (data/sec.ts). Needs SEC_CONTACT_EMAIL. Optional. */
  filings?: { lookbackDays: number };
  /** The scan during market hours. Needs Alpaca's free data keys. Optional; off when absent. */
  intraday?: IntradaySettings;
  /** The moonshot scout and its small, separate paper bucket. Optional; off when absent. */
  moonshot?: MoonshotSettings;
  /** Scan every liquid US stock, not just the watch list. Needs Alpaca's free data keys. Optional. */
  universe?: UniverseSettings;
  /** Crypto ideas, in their own paper record: never in the stock account or the money gate. Optional. */
  crypto?: CryptoSettings;
  /** Futures and commodities through ETF stand-ins, in their own paper record. Optional. */
  futures?: FuturesSettings;
  /** Cooldown after a stop and a pause after a losing streak (see risk/protections.ts). Optional. */
  protections?: { cooldownDays: number; streakPause: number };
  /**
   * Short ideas. With `enabled` false the Risk Desk turns every short down (recorded and graded, never
   * alerted, never a ticket), in the stock, crypto and futures scans. Research and shadow grading (the
   * lab, backtests, the league, the council) ignore it (risk/riskDesk.ts withoutShortsSwitch). `minAccount` is the real-money balance
   * to reach before switching them back on; it is shown in the reason. Optional; shorts are on when absent.
   */
  shorts?: { enabled: boolean; minAccount?: number };
  /** Quinn, the quant desk (desk/quant, agents/quinn.ts): its daily picks, in shadow by default. Optional. */
  quant?: QuantSettings;
  /**
   * The mood gate (lab/moodGate.ts): a champion is held back in a market mood only when the lab proves it
   * loses there. On when absent; `enabled: false` turns it off.
   */
  moodGate?: { enabled: boolean };
  /**
   * The scoreboard (lab/scoreboardRound.ts): ranks every strategy by how much evidence it has and records
   * what size it would get. Shadow only: `shadow` must be true, since nothing built lets it change a size,
   * veto, alert or ticket, and a config with `shadow: false` is refused. Off when absent.
   */
  scoreboard?: { enabled: boolean; shadow: boolean };
}

export interface QuantSettings {
  /** Read the quant desk's picks file at the morning scan. */
  enabled: boolean;
  /** Where the desk job restores the picks (`python -m quant score --out`), relative to desk/ or absolute. */
  picksPath: string;
  /**
   * false (the default): every pick is recorded and graded in shadow, never alerted, never ticketed.
   * true: picks go through the Risk Desk and the same alert path as Rico's ideas, but only while the quant
   * champion's status is proven (never unproven or benched).
   */
  alerts: boolean;
  /** At most this many picks a session, strongest first. */
  maxPerDay: number;
}

export interface FuturesSettings {
  /** ETF symbol to the futures market it stands in for, e.g. "GLD": "gold futures". */
  standIns: Record<string, string>;
  riskPerTradePct: number;
  maxPerDay: number;
}

export interface UniverseSettings {
  /** Every US-listed stock and ETF that clears the Risk Desk's price and volume floors. */
  allStocks: boolean;
  /** At most this many, most traded (in dollars) first, so a run stays within free data limits. */
  maxSymbols: number;
  /**
   * A stock or fund whose average daily range over the last 20 sessions is under this percent of its
   * price is left out: cash-like and T-bill funds move a cent or two a day, so any stop is a few cents
   * and the cost of a round trip alone is several times the risk (SHV, BIL, MINT, USFR). Default 0.4.
   */
  minRangePct?: number;
}

export interface CryptoSettings {
  /** Pairs as Alpaca names them, e.g. "BTC/USD". */
  symbols: string[];
  /** Risk per crypto idea, % of the paper account. */
  riskPerTradePct: number;
  /** Crypto ideas a day, on top of the stock budgets. */
  maxPerDay: number;
}

export interface IntradaySettings {
  /** Minutes after the open before the first intraday idea, so today's bar has some shape. */
  startAfterOpenMinutes: number;
  /** No new intraday idea this many minutes before the out-by time: too little day left. */
  stopBeforeOutByMinutes: number;
  /**
   * Intraday alerts a day, pre-market and in-session together: their share of `risk.maxAlertsPerDay`
   * (never above it), so the pre-market run never uses up the morning plans' alerts. Morning and intraday
   * alerts together stay within `risk.maxAlertsPerDay`. Default 2 (flow/state.ts).
   */
  maxAlertsPerDay?: number;
  /**
   * When pre-market scans start, "HH:MM" in the desk's time zone. Pre-market ideas are for the regular
   * session and are labeled as such: pre-market prices are thin. Absent: no pre-market scans.
   */
  preMarketStart?: string;
  /**
   * The morning list's time, "HH:MM" in the desk's time zone. Alerts made before it (overnight,
   * pre-market, an early morning scan) are held and sent together then, so nothing pings in the night.
   */
  digestAt?: string;
}

export interface MoonshotSettings {
  /** Risk per moonshot, % of the account: smaller than a normal alert's. */
  riskPerTradePct: number;
  /** Moonshot alerts a day, on top of the normal budget. */
  maxPerDay: number;
  minPrice: number;
  minAvgVolume: number;
  /** Candidates checked for a setup each morning, best-scored first. */
  maxCandidates: number;
  /** Reddit mentions in the last 24 hours to count as buzz. */
  minMentions: number;
  /** FINRA days to cover that counts as heavy short interest. */
  minDaysToCover: number;
}

/**
 * The position-size setting for paper tickets. "risk" takes the Risk Desk's size; "shares" and
 * "dollars" ask for a fixed size, which is never allowed above the Risk Desk's size.
 */
export interface ExecutionSettings {
  sizing: "risk" | "shares" | "dollars";
  /** For sizing "shares". */
  shares?: number;
  /** For sizing "dollars": the position's value at the entry price. */
  dollars?: number;
  /** Filled paper trades the money gate needs before real money is even discussed. */
  gateTrades: number;
}

export interface AiSettings {
  /** The Claude model every seat uses. */
  model: string;
  /** The seats go quiet for the rest of the month once this much is spent. */
  monthlyBudgetUsd: number;
  /** The seats go quiet for the rest of the day (UTC) once this much is spent that day. Default 20. */
  dailyBudgetUsd?: number;
  /** Dollars per million tokens, for the spend record and the estimate. */
  prices: { inputPerMTok: number; outputPerMTok: number };
  /** Switch single seats off (true or absent means on, once the key is set). */
  seats?: Partial<
    Record<
      | "chief"
      | "ivan"
      | "dayLong"
      | "dayShort"
      | "twoDay"
      | "threeDay"
      | "week"
      | "moonshot"
      | "rules"
      | "swarm",
      boolean
    >
  >;
  /** Desk debates a day, at most one per window (flow/debate.ts debateWindow). Default 4. */
  debatesPerDay?: number;
  /**
   * The nightly strategy swarm (agents/swarm.ts): the AI drafts new rules each night and the lab tests
   * them. Off unless `enabled` is true. It stops for the month once it alone has spent `monthlyBudgetUsd`,
   * and always once the whole desk's monthly budget is spent.
   */
  swarm?: { enabled: boolean; monthlyBudgetUsd: number; rulesPerNight: number };
}
