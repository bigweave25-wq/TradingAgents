import type { Bucket } from "../core/buckets.ts";
import { nextTradingDay, outByFor } from "../core/calendar.ts";
import { clockLabel, dayLabel } from "../core/clock.ts";
import type { DeskConfig, Proposal } from "../core/types.ts";
import { copyTicket, type OrderTicket, ticketLine } from "../exec/ticket.ts";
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

/** Checks that ran on this alert: each one drops off the not-yet-checked list. */
export interface AlertChecks {
  /** Hank's market-mood line. */
  market?: string;
  /** Ivan's case-against line. */
  caseAgainst?: string;
  /** The idea's bucket, when it isn't a morning plan, and for an intraday idea the time it was spotted. */
  bucket?: Bucket;
  spottedAt?: string;
  /** Spotted before the open, on thin pre-market prices: the plan is for the regular session. */
  preMarket?: boolean;
}

/** The alert in the blueprint's phone format: what to do, in plain words. */
export function formatAlert(
  p: Proposal,
  ruling: RiskRuling,
  config: DeskConfig,
  equity: number,
  record: SetupRecord,
  agents: string,
  ticket?: OrderTicket,
  checks: AlertChecks = {},
): string {
  const notChecked = NOT_YET_CHECKED.filter(
    (name) => !(name.startsWith("Hank") && checks.market) && !(name.startsWith("Ivan") && checks.caseAgainst),
  );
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
  const far = usd(long ? p.entryHigh : p.entryLow);
  const spotted = !checks.spottedAt
    ? []
    : checks.preMarket
      ? [
          `Spotted before the open at ${clockLabel(checks.spottedAt)} ${tz}, on thin pre-market prices: few trades, and a pre-market move can fade at the bell.`,
        ]
      : [`Spotted during the session at ${clockLabel(checks.spottedAt)} ${tz}, on today's prices so far.`];
  const header =
    checks.bucket === "moonshot"
      ? [
          `MOONSHOT (paper) from ${agents}`,
          "HIGH RISK: small size on purpose. These can run hard or collapse fast.",
          ...spotted,
        ]
      : checks.preMarket
        ? [`PRE-MARKET IDEA (paper) from ${agents}`, ...spotted]
        : checks.spottedAt
          ? [`INTRADAY IDEA (paper) from ${agents}`, ...spotted]
          : [`DAY TRADE (paper) from ${agents}`];
  const gateNote =
    checks.bucket === "moonshot"
      ? " Moonshots never count toward the money gate."
      : checks.spottedAt
        ? " Kept apart from the money gate until intraday ideas show a record."
        : "";
  // The IBKR bridge (desk/broker) trades the morning plans, on its paper account; nothing places the rest.
  const paper =
    !checks.spottedAt && (checks.bucket ?? "core") === "core"
      ? "Paper only: the desk places no order. If the IBKR bridge is running, it places this plan on an IBKR paper account."
      : "Paper only: nothing is ordered.";
  const footer = checks.preMarket
    ? `For today's regular session only, from the opening bell until the out-by time. Enter only if it trades ${long ? "up" : "down"} into the range after the open; if it opens past ${far}, skip it.${gateNote} ${paper}`
    : checks.spottedAt
      ? `For today only, until the out-by time. Enter only if it trades ${long ? "up" : "down"} into the range from here; if it is already past ${far}, skip it.${gateNote} ${paper}`
      : `For ${dayLabel(session)} only (planned from ${dayLabel(p.basedOn)}'s close). If it opens past ${far}, this alert has expired.${gateNote} ${paper}`;
  return [
    ...header,
    `${long ? "BUY" : "SELL SHORT"} ${p.symbol} between ${usd(p.entryLow)} and ${usd(p.entryHigh)}`,
    `STOP: ${long ? "sell" : "buy back"} everything if it trades at ${usd(p.stop)}`,
    `TARGET: ${long ? "sell" : "cover"} half at ${usd(p.target1)}, the rest at ${usd(p.target2)}`,
    `OUT BY: ${clockLabel(outBy)} ${tz} no matter what${early}`,
    ticket && ticket.quantity !== ruling.shares
      ? `SIZE: ${ticket.quantity} shares = ${usd(ticket.riskDollars)} at risk (${ticket.sizing}; the Risk Desk allows ${ruling.shares})`
      : `SIZE: ${ruling.shares} shares = ${usd(ruling.riskDollars)} at risk (${config.risk.riskPerTradePct}% of ${whole(equity)})`,
    `CONFIDENCE: ${confidence}${backtest}`,
    `WHY: ${p.why}`,
    ...(checks.market ? [`MARKET (Hank): ${checks.market}`] : []),
    ...(checks.caseAgainst ? [checks.caseAgainst] : []),
    `NOT YET CHECKED: ${notChecked.join(", ")}`,
    ...(ticket ? [ticketLine(ticket)] : []),
    footer,
    ...(ticket ? ["", copyTicket(ticket)] : []),
  ].join("\n");
}
