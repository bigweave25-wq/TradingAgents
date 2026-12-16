import type { DeskConfig, Proposal } from "../core/types.ts";
import { PROBATION } from "../flow/probation.ts";
import { LONG_SIZE_BELOW_TREND, LONGS_BELOW_TREND, type Regime, TREND_BUFFER } from "./regime.ts";
import {
  DEFAULT_MAX_OPEN_DAY_TRADES,
  type DeskState,
  deskStop,
  ECON_SIZE_FACTOR,
  moonshotView,
  shortsOff,
} from "./riskDesk.ts";

/** The flip for an idea turned down because it moves closely with an open trade. */
export const LINK_FLIP =
  "Risk Desk: no open trade it moves closely with (close or skip the linked one first)";

/**
 * "What would flip a no": for an idea that was turned down, the one change that would have made each
 * check say yes. A learning aid only. It changes nothing: no idea is resized, re-levelled or re-sent.
 * Each line names the voter (the Risk Desk or Hank's trend dial) and the change, in plain words.
 */
export function flips(
  p: Proposal,
  state: DeskState,
  config: DeskConfig,
  holdDays = 1,
  regime: Regime | null = null,
): string[] {
  const r = config.risk;
  const out: string[] = [];
  const desk = (s: string) => out.push(`Risk Desk: ${s}`);
  const dir = p.side === "long" ? 1 : -1;
  const far = p.side === "long" ? p.entryHigh : p.entryLow;
  const riskPerShare = dir * (far - p.stop);
  const reward = dir * (p.target1 - far);
  const usd = (x: number) => `$${x.toFixed(2)}`;

  const stop = deskStop(state, config);
  if (stop) desk(`the desk out of watch-only (${stop}); that is the desk's state, not this idea`);
  const noShorts = p.side === "short" ? shortsOff(config) : null;
  if (noShorts) desk(`shorts switched back on (desk.json shorts.enabled; ${noShorts})`);
  if (!(riskPerShare > 0))
    desk(`a stop on the other side of the entry (${p.side === "long" ? "below" : "above"} ${usd(far)})`);
  if (p.lastClose < r.minPrice)
    desk(`a price of ${usd(r.minPrice)} or more; nothing in the idea changes that`);
  if (p.avgVolume < r.minAvgVolume)
    desk(
      `${r.minAvgVolume.toLocaleString("en-US")}+ shares a day on average; nothing in the idea changes that`,
    );
  if (riskPerShare > 0) {
    const roundTrip = 2 * far * (config.costs.slippageBps / 10_000) + 2 * config.costs.commissionPerShare;
    const need = Math.max(r.minRewardRisk * riskPerShare, r.minRewardToCost * roundTrip);
    if (reward < need - 0.005) desk(`target 1 at ${usd(far + dir * need)} instead of ${usd(p.target1)}`);
    // The size cuts the Risk Desk makes after sizing (probation, a long below the trend, an event day):
    // one share is left only when the full size (`shares` or more) was big enough to survive them.
    const cuts: string[] = [];
    let factor = 1;
    if (state.probation?.has(p.recipeId)) {
      factor *= PROBATION.sizeFactor;
      cuts.push("probation");
    }
    if ((state.trend === "down" || state.trend === "caution") && p.side === "long") {
      factor *= LONG_SIZE_BELOW_TREND;
      cuts.push("a long below the trend");
    }
    if (state.econ?.action === "halve") {
      factor *= ECON_SIZE_FACTOR;
      cuts.push(state.econ.label);
    }
    const shares = Math.ceil(1 / factor - 1e-9);
    const after = cuts.length ? ` after the size is cut for ${cuts.join(", ")}` : "";
    const maxRisk = (state.equity * r.riskPerTradePct) / 100;
    if (maxRisk > 0 && Math.floor(maxRisk / riskPerShare) < shares)
      desk(
        `a stop within ${usd(maxRisk / shares)} of the entry (at ${usd(far - (dir * maxRisk) / shares)}), so ${shares === 1 ? "one share fits the risk" : `one share is left${after}`}`,
      );
    const maxValue = (state.equity * r.maxPositionPct) / 100;
    if (Math.floor(maxValue / far) < shares)
      desk(
        `a price under ${usd(maxValue / shares)}, so one share fits the ${r.maxPositionPct}% position limit${after}; nothing in the idea changes that`,
      );
    const cash = Math.max(0, state.equity - (state.capitalInUse ?? 0));
    if (Math.floor(cash / far) === 0)
      desk(`about ${usd(far - cash)} of cash freed by an open paper trade closing`);
  }
  if (state.symbolsToday.has(p.symbol)) desk(`another day: ${p.symbol} already has today's alert`);
  if (state.stoppedToday.has(p.symbol)) desk(`another day: ${p.symbol} was stopped out today`);
  const cooling = state.coolingOff?.get(p.symbol);
  if (cooling) desk(`a session after ${cooling}, when ${p.symbol}'s cooldown ends`);
  if (state.earnings?.get(p.symbol)) desk(`a session clear of ${p.symbol}'s earnings`);
  const dayCap = r.maxOpenDayTrades ?? DEFAULT_MAX_OPEN_DAY_TRADES;
  if (holdDays === 1 && (state.openDayTrades?.size ?? 0) >= dayCap)
    desk(`one of today's ${state.openDayTrades?.size} open day trades finishing first`);
  if (holdDays > 1 && state.openTrades >= r.maxOpenTrades)
    desk(
      `one of the ${state.openTrades} overnight trades closing, or a day trade instead of a ${holdDays}-day hold`,
    );

  if (
    regime &&
    regime.trend === "down" &&
    p.side === "long" &&
    (state.longsToday ?? 0) >= LONGS_BELOW_TREND
  ) {
    const back = regime.average * (1 + TREND_BUFFER);
    out.push(
      `Hank (trend dial): ${regime.symbol} closing above ${usd(back)} (${TREND_BUFFER * 100}% over its ${regime.days}-day average), or no other long today`,
    );
  }
  return out;
}

/** The same for a moonshot, against its own risk, price, volume and alert budget. */
export function moonshotFlips(
  p: Proposal,
  state: DeskState,
  config: DeskConfig,
  regime: Regime | null = null,
): string[] {
  const view = moonshotView(state, config);
  return view ? flips(p, view.state, view.config, 1, regime) : [];
}
