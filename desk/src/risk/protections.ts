import { nextTradingDay } from "../core/calendar.ts";
import type { OutcomeStatus } from "../core/types.ts";

/**
 * Protections, after freqtrade's: plain rules that step back after losses, on top of the Risk Desk's
 * daily and weekly stops. A stock that hit its stop sits out a few sessions (a cooldown), and a run of
 * losing alerts pauses the desk for the next session. Pure, so the lab replays them exactly as live.
 */
export interface ProtectionSettings {
  /** Sessions a stock sits out after its alert hit the stop, not counting the day of the stop. */
  cooldownDays: number;
  /** This many losing alerts in a row pause new alerts for the next session. 0 turns it off. */
  streakPause: number;
}

/** One graded alert, worst case, as the protections see it. */
export interface PastTrade {
  symbol: string;
  tradeDate: string;
  status: OutcomeStatus;
  pnl: number;
  /** False when the entry never filled: a no-fill is neither a win nor a loss. */
  filled: boolean;
}

export interface ProtectionState {
  /** Stocks still cooling off after a stop, each with the last session it sits out. */
  coolingOff: Map<string, string>;
  /** Why new alerts are paused today, or null. */
  pause: string | null;
}

/** The session `n` trading days after `date`. */
export function addTradingDays(date: string, n: number): string {
  let d = date;
  for (let i = 0; i < n; i++) d = nextTradingDay(d);
  return d;
}

/** What the protections hold back on `today`, given every graded alert before it. */
export function protectionsOn(
  past: readonly PastTrade[],
  today: string,
  settings: ProtectionSettings | undefined,
): ProtectionState {
  const coolingOff = new Map<string, string>();
  if (!settings) return { coolingOff, pause: null };
  const before = past.filter((t) => t.tradeDate < today);

  if (settings.cooldownDays > 0) {
    for (const t of before) {
      if (t.status !== "stop") continue;
      const until = addTradingDays(t.tradeDate, settings.cooldownDays);
      if (today <= until && (coolingOff.get(t.symbol) ?? "") < until) coolingOff.set(t.symbol, until);
    }
  }

  let pause: string | null = null;
  if (settings.streakPause > 0) {
    const filled = before.filter((t) => t.filled).sort((a, b) => a.tradeDate.localeCompare(b.tradeDate));
    let streak = 0;
    for (let i = filled.length - 1; i >= 0 && (filled[i] as PastTrade).pnl < 0; i--) streak++;
    const last = filled.at(-1);
    if (last && streak >= settings.streakPause && today <= nextTradingDay(last.tradeDate)) {
      pause = `${streak} losing alerts in a row (the last on ${last.tradeDate}): a one-session pause`;
    }
  }
  return { coolingOff, pause };
}
