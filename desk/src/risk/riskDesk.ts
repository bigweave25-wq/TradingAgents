import type { DeskConfig, Proposal } from "../core/types.ts";
import { PROBATION } from "../flow/probation.ts";
import { LONG_SIZE_BELOW_TREND } from "./regime.ts";

/**
 * The Risk Desk: plain code that no agent can talk past. It sizes every trade and vetoes anything that
 * breaks a limit in blueprint.md. A veto cannot be outvoted.
 */

/** Where the paper account stands when the Risk Desk rules. */
export interface DeskState {
  /** Paper account value: the starting size plus every graded alert's profit or loss. */
  equity: number;
  /** The highest the paper account has been. */
  peakEquity: number;
  /** Realized profit or loss today and this week (negative is a loss). */
  pnlToday: number;
  pnlThisWeek: number;
  lossesToday: number;
  alertsToday: number;
  /** Moonshot alerts today, which have their own budget (counted apart from `alertsToday`). */
  moonshotsToday?: number;
  /** Intraday alerts today (pre-market and in-session), also in `alertsToday`: their share (flow/state.ts). */
  intradayAlertsToday?: number;
  /** Names the budget `alertsToday` counts against in the watch-only reason, e.g. "intraday". */
  budgetName?: string;
  /** Positions in the stock account carried over from earlier sessions (multi-day holds still on). */
  openTrades: number;
  /**
   * Dollars tied up in the stock account's positions: the carried ones plus today's alerts. A new trade
   * gets only the cash that's left (no margin). Missing means none.
   */
  capitalInUse?: number;
  /** Symbols already alerted today: one entry per stock per day. */
  symbolsToday: ReadonlySet<string>;
  /** Symbols stopped out today: no re-entry. */
  stoppedToday: ReadonlySet<string>;
  /** Symbols still cooling off after an earlier stop, each with the last session they sit out. */
  coolingOff?: ReadonlyMap<string, string>;
  /** Why new alerts are paused after a losing streak, or null. */
  pause?: string | null;
  /** Stocks reporting earnings around the session, each with why (see data/earnings.ts). */
  earnings?: ReadonlyMap<string, string>;
  /** Recipes on probation (flow/probation.ts): their alerts are sized at half. */
  probation?: ReadonlySet<string>;
  /** The trend dial (risk/regime.ts): in a downtrend, longs are sized down and counted. */
  trend?: "up" | "down" | "caution";
  /** A Fed, CPI or jobs-report session (data/econ.ts): sizes halved, or no new day trades. */
  econ?: { action: "halve" | "skip"; label: string } | null;
  /** Long alerts already out today. */
  longsToday?: number;
  /**
   * Today's day-trade alerts (morning plans and intraday ideas) still open, by idea id: alerted and not
   * yet finished. Missing means none are counted.
   */
  openDayTrades?: Set<string>;
  killSwitch: boolean;
  /** Set when the account fell `drawdownHaltPct` from its high; only `resume --halt` clears it. */
  halted: boolean;
}

/** Day trades open at once when `risk.maxOpenDayTrades` is not set (blueprint.md: 2 open day trades). */
export const DEFAULT_MAX_OPEN_DAY_TRADES = 2;

/** On a Fed, CPI or jobs-report session, new paper trades are this share of their normal size. */
export const ECON_SIZE_FACTOR = 0.5;

export interface RiskRuling {
  approved: boolean;
  shares: number;
  riskDollars: number;
  /** Every limit the proposal broke. Empty when approved. */
  vetoes: string[];
  /** The desk is watch-only for the rest of the day or week: nothing will be approved. */
  watchOnly: string | null;
}

const pct = (x: number) => `${Number(x.toFixed(2))}%`;
const money = (x: number) => `$${x.toLocaleString("en-US", { maximumFractionDigits: 2 })}`;

/** Why short ideas are off (`shorts.enabled` false in desk.json), or null when they are allowed. */
export function shortsOff(config: Pick<DeskConfig, "shorts">): string | null {
  const s = config.shorts;
  if (!s || s.enabled) return null;
  return s.minAccount
    ? `shorts are off until the real account holds ${money(s.minAccount)}`
    : "shorts are off (desk.json shorts.enabled)";
}

/**
 * The config with the live shorts switch taken out, for research and shadow grading. `shorts.enabled`
 * false stops shorts from reaching the phone or a ticket; the lab, backtests, the league and the
 * council's shadow record keep testing and grading shorts exactly as with shorts on.
 */
export function withoutShortsSwitch<T extends Pick<DeskConfig, "shorts">>(config: T): T {
  if (config.shorts === undefined) return config;
  const { shorts: _live, ...rest } = config;
  return rest as T;
}

/** Why the whole desk is watch-only right now, or null. Checked before any single trade. */
export function deskStop(state: DeskState, config: DeskConfig): string | null {
  const r = config.risk;
  const base = config.account.size;
  if (state.killSwitch) return "the kill switch is on";
  if (state.halted)
    return `the paper account fell ${pct(r.drawdownHaltPct)} from its high; run "resume --halt" on the desk after a review`;
  if (
    state.peakEquity > 0 &&
    (state.peakEquity - state.equity) / state.peakEquity >= r.drawdownHaltPct / 100
  ) {
    return `the paper account is ${pct(r.drawdownHaltPct)} or more below its high`;
  }
  if (-state.pnlToday >= (base * r.dailyStopPct) / 100)
    return `the daily stop (${pct(r.dailyStopPct)}) was hit`;
  if (-state.pnlThisWeek >= (base * r.weeklyStopPct) / 100)
    return `the weekly stop (${pct(r.weeklyStopPct)}) was hit`;
  if (state.lossesToday >= r.maxLossesPerDay) return `${state.lossesToday} losing trades today`;
  if (state.pause) return state.pause;
  if (state.alertsToday >= r.maxAlertsPerDay)
    return `the daily budget of ${r.maxAlertsPerDay} ${state.budgetName ? `${state.budgetName} ` : ""}alerts is spent`;
  return null;
}

/**
 * `holdDays`: sessions the idea would be held (1 for a day trade). A multi-day idea is held back while
 * `maxOpenTrades` positions are already carried overnight.
 */
/** The default for `risk.minStopPct`: 0.3% keeps a round trip's cost (about 0.1%) near a third of the risk. */
export const DEFAULT_MIN_STOP_PCT = 0.3;

/** Why a stop is too close to the entry for the costs to be worth it, or null. */
export function stopTooTight(entry: number, stop: number, minPct = DEFAULT_MIN_STOP_PCT): string | null {
  if (!(entry > 0)) return null;
  const pct = (Math.abs(entry - stop) / entry) * 100;
  return pct < minPct
    ? `stop is only ${pct.toFixed(2)}% from the entry, under ${minPct}%: the round-trip cost would eat the risk`
    : null;
}

export function rule(p: Proposal, state: DeskState, config: DeskConfig, holdDays = 1): RiskRuling {
  const r = config.risk;
  const watchOnly = deskStop(state, config);
  const vetoes: string[] = watchOnly ? [`watch-only: ${watchOnly}`] : [];

  const dir = p.side === "long" ? 1 : -1;
  const far = p.side === "long" ? p.entryHigh : p.entryLow;
  const riskPerShare = dir * (far - p.stop);
  const reward = dir * (p.target1 - far);

  const noShorts = p.side === "short" ? shortsOff(config) : null;
  if (noShorts) vetoes.push(noShorts);
  if (!(riskPerShare > 0)) vetoes.push("no valid stop beyond the entry");
  const tight = stopTooTight(far, p.stop, r.minStopPct);
  if (riskPerShare > 0 && tight) vetoes.push(tight);
  if (!config.outBy) vetoes.push("no out-by time");
  if (p.lastClose < r.minPrice) vetoes.push(`price ${money(p.lastClose)} is under ${money(r.minPrice)}`);
  if (p.avgVolume < r.minAvgVolume) {
    vetoes.push(
      `average volume ${p.avgVolume.toLocaleString("en-US")} is under ${r.minAvgVolume.toLocaleString("en-US")}`,
    );
  }
  // Prices are in cents, so allow half a cent of rounding.
  if (riskPerShare > 0 && reward < r.minRewardRisk * riskPerShare - 0.005) {
    vetoes.push(`target 1 is ${(reward / riskPerShare).toFixed(2)}x the risk, under ${r.minRewardRisk}x`);
  }
  const roundTripCost = 2 * far * (config.costs.slippageBps / 10_000) + 2 * config.costs.commissionPerShare;
  if (reward < r.minRewardToCost * roundTripCost) {
    vetoes.push(`target 1 is under ${r.minRewardToCost}x the round-trip cost`);
  }
  if (state.symbolsToday.has(p.symbol)) vetoes.push(`${p.symbol} already has an alert today`);
  if (state.stoppedToday.has(p.symbol)) vetoes.push(`${p.symbol} was stopped out today: no re-entry`);
  const cooling = state.coolingOff?.get(p.symbol);
  if (cooling) vetoes.push(`${p.symbol} hit its stop recently: cooling off through ${cooling}`);
  const report = state.earnings?.get(p.symbol);
  if (report) vetoes.push(`${p.symbol} ${report}: no new trades around earnings`);

  if (state.econ?.action === "skip" && holdDays === 1)
    vetoes.push(`${state.econ.label} today: no new day trades`);

  const dayCap = r.maxOpenDayTrades ?? DEFAULT_MAX_OPEN_DAY_TRADES;
  const openDay = state.openDayTrades?.size ?? 0;
  if (holdDays === 1 && openDay >= dayCap)
    vetoes.push(`${openDay} day trades are already open today (the limit is ${dayCap})`);

  if (holdDays > 1 && state.openTrades >= r.maxOpenTrades)
    vetoes.push(`${state.openTrades} trades are already held overnight (the limit is ${r.maxOpenTrades})`);

  // Size: lose `riskPerTradePct` of the account at the stop, never more than `maxPositionPct` of it in
  // one stock, and no margin: never more than the cash the open positions leave. Sized on the far end of
  // the entry range, the worst fill allowed.
  let shares = 0;
  if (riskPerShare > 0 && far > 0) {
    const byRisk = Math.floor((state.equity * r.riskPerTradePct) / 100 / riskPerShare);
    const byPosition = Math.floor((state.equity * r.maxPositionPct) / 100 / far);
    const cash = Math.max(0, state.equity - (state.capitalInUse ?? 0));
    const byCash = Math.floor(cash / far);
    shares = Math.max(0, Math.min(byRisk, byPosition, byCash));
    if (byCash === 0 && byRisk > 0 && byPosition > 0)
      vetoes.push(`no cash left: $${Math.round(state.capitalInUse ?? 0)} is already in open paper trades`);
    if (state.probation?.has(p.recipeId)) shares = Math.floor(shares * PROBATION.sizeFactor);
    if ((state.trend === "down" || state.trend === "caution") && p.side === "long")
      shares = Math.floor(shares * LONG_SIZE_BELOW_TREND);
    if (state.econ?.action === "halve") shares = Math.floor(shares * ECON_SIZE_FACTOR);
    if (shares === 0 && byCash > 0) vetoes.push("the account is too small for even one share at this risk");
  }
  return {
    approved: vetoes.length === 0,
    shares,
    riskDollars: Math.round(shares * Math.max(riskPerShare, 0) * 100) / 100,
    vetoes,
    watchOnly,
  };
}

/**
 * The Risk Desk's ruling on a moonshot: every normal rule, with the moonshot's smaller risk per trade,
 * its own price and volume floors, and its own daily budget in place of the normal one.
 */
export function ruleMoonshot(p: Proposal, state: DeskState, config: DeskConfig): RiskRuling {
  const view = moonshotView(state, config);
  if (!view)
    return { approved: false, shares: 0, riskDollars: 0, vetoes: ["moonshots are off"], watchOnly: null };
  return rule(p, view.state, view.config);
}

/** The state and limits a moonshot is ruled on: its own risk, price, volume and alert budget. */
export function moonshotView(
  state: DeskState,
  config: DeskConfig,
): { state: DeskState; config: DeskConfig } | null {
  const m = config.moonshot;
  if (!m) return null;
  const risk = {
    ...config.risk,
    riskPerTradePct: m.riskPerTradePct,
    minPrice: m.minPrice,
    minAvgVolume: m.minAvgVolume,
    maxAlertsPerDay: m.maxPerDay,
  };
  // Moonshots have their own small budget: the day-trade cap counts morning plans and intraday ideas.
  const { openDayTrades: _day, ...rest } = state;
  return { state: { ...rest, alertsToday: state.moonshotsToday ?? 0 }, config: { ...config, risk } };
}
