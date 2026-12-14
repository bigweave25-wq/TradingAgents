import { nextTradingDay, outByFor } from "../core/calendar.ts";
import { clockLabel, dayLabel } from "../core/clock.ts";
import type { DeskConfig, Proposal } from "../core/types.ts";
import { type OrderTicket, ticketLine } from "../exec/ticket.ts";
import type { RiskRuling } from "../risk/riskDesk.ts";
import type { SetupRecord } from "./record.ts";

const usd = (x: number) => `$${x.toFixed(2)}`;
const whole = (x: number) => `$${Math.round(x).toLocaleString("en-US")}`;
const signedR = (r: number) => `${r >= 0 ? "+" : ""}${r.toFixed(2)}R`;

/** Checks from blueprint.md that are not built yet, named on every alert until they are. */
export const NOT_YET_CHECKED = [
  "Sam (entry timing)",
  "Ivan (case against)",
  "Hank (market mood)",
  "Dex (in play)",
];

/** The alert in the blueprint's phone format: what to do, in plain words. */
export function formatAlert(
  p: Proposal,
  ruling: RiskRuling,
  config: DeskConfig,
  equity: number,
  record: SetupRecord,
  agents: string,
  ticket?: OrderTicket,
): string {
  const long = p.side === "long";
  const tz = config.timezoneLabel;
  const session = nextTradingDay(p.basedOn);
  const outBy = outByFor(session, config.outBy, config.timezone);
  const early = outBy !== config.outBy ? " (early close)" : "";
  const confidence =
    record.grade === null
      ? `Unproven. ${record.graded} graded call${record.graded === 1 ? "" : "s"} so far`
      : `${record.confidence}. Setup grade ${record.grade}, ${record.graded} graded calls, ${signedR(record.avgR ?? 0)} average`;
  const t = record.lastTrial;
  const backtest = t
    ? `; backtest ${t.avgR === null ? "n/a" : signedR(t.avgR)} a trade over ${t.trades} trades, ${t.dateFrom} to ${t.dateTo}`
    : "";
  return [
    `DAY TRADE (paper) from ${agents}`,
    `${long ? "BUY" : "SELL SHORT"} ${p.symbol} between ${usd(p.entryLow)} and ${usd(p.entryHigh)}`,
    `STOP: ${long ? "sell" : "buy back"} everything if it trades at ${usd(p.stop)}`,
    `TARGET: ${long ? "sell" : "cover"} half at ${usd(p.target1)}, the rest at ${usd(p.target2)}`,
    `OUT BY: ${clockLabel(outBy)} ${tz} no matter what${early}`,
    ticket && ticket.quantity !== ruling.shares
      ? `SIZE: ${ticket.quantity} shares = ${usd(ticket.riskDollars)} at risk (${ticket.sizing}; the Risk Desk allows ${ruling.shares})`
      : `SIZE: ${ruling.shares} shares = ${usd(ruling.riskDollars)} at risk (${config.risk.riskPerTradePct}% of ${whole(equity)})`,
    `CONFIDENCE: ${confidence}${backtest}`,
    `WHY: ${p.why}`,
    `NOT YET CHECKED: ${NOT_YET_CHECKED.join(", ")}`,
    ...(ticket ? [ticketLine(ticket)] : []),
    `For ${dayLabel(session)} only (planned from ${dayLabel(p.basedOn)}'s close). If it opens past ${usd(long ? p.entryHigh : p.entryLow)}, this alert has expired. Paper only: nothing is ordered.`,
  ].join("\n");
}
