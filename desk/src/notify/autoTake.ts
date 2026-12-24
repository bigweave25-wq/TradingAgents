import type { Ledger } from "../core/db.ts";
import type { DeskConfig } from "../core/types.ts";

/**
 * Auto-take: with desk.json "autoTake": { "enabled": true }, an alert you don't answer counts as one
 * you took on paper. Its exit cues and its evening card then go as if you had tapped Paper trade it.
 * Pass still leaves it out, and Paper trade it still works. It places no order of any kind: the paper
 * engine already files a paper ticket for every alert, tap or not, and the gate counts those tickets,
 * so this changes only which messages reach the phone. Off unless desk.json switches it on.
 */
export const autoTakeOn = (config: Pick<DeskConfig, "autoTake">): boolean =>
  config.autoTake?.enabled === true;

/** The line an alert carries while auto-take is on, so the phone says what the desk records. */
export const AUTO_TAKE_LINE = "Counted as taken on paper unless you tap Pass. No order is placed.";

/**
 * True when this alert counts as taken: you tapped Paper trade it, or auto-take is on and you didn't
 * tap Pass.
 */
export function takenOnPaper(
  ledger: Pick<Ledger, "userAction">,
  alertId: string,
  config: Pick<DeskConfig, "autoTake">,
): boolean {
  const tap = ledger.userAction(alertId)?.action;
  if (tap === "paper_trade") return true;
  if (tap === "pass") return false;
  return autoTakeOn(config);
}
