import { type Bucket, bucketOf } from "../core/buckets.ts";
import { completedBars, newYorkNow } from "../core/clock.ts";
import type { Ledger, TicketRow } from "../core/db.ts";
import type { Bar, DeskConfig } from "../core/types.ts";
import { type DailyBarsProvider, DataError } from "../data/provider.ts";
import { type Costs, minimumTopUp } from "../engine/grade.ts";
import { bootstrapLowerMean } from "../lab/stats.ts";
import { type ExecutionAdapter, requirePaper, type TicketResult } from "./adapter.ts";
import { executionSettings, type OrderTicket } from "./ticket.ts";

/** The least a paper trade pays (lab/lab.ts harshCosts): three times the slippage, 10 bps a side or more. */
const leastPaperCosts = (base: Costs): Costs => ({
  ...base,
  slippageBps: Math.max(10, 3 * base.slippageBps),
});

/** Saves a new ticket to the ledger and hands it to the (paper) adapter. */
export async function fileTicket(
  ledger: Ledger,
  adapter: ExecutionAdapter,
  ticket: OrderTicket,
): Promise<void> {
  requirePaper(adapter);
  ledger.addTicket(ticket, adapter.name);
  await adapter.accept(ticket);
}

export interface SettleResult {
  settled: TicketResult[];
  cancelled: string[];
  skipped: string[];
}

/**
 * Plays every working ticket forward against real finished daily bars and records the result. A ticket
 * whose session starts after the kill switch went on is cancelled instead: the kill switch means no new
 * trades. A ticket for the same day the switch went on is still played out, since it may have been
 * entered before the tap, and the pessimistic answer is to count it.
 */
export async function settleTickets(
  ledger: Ledger,
  adapter: ExecutionAdapter,
  provider: DailyBarsProvider,
  now = new Date(),
): Promise<SettleResult> {
  requirePaper(adapter);
  const result: SettleResult = { settled: [], cancelled: [], skipped: [] };
  const working = ledger.tickets("working");
  if (working.length === 0) return result;

  const killedOn =
    ledger.getState("kill_switch") === "on"
      ? newYorkNow(new Date(ledger.stateSince("kill_switch") ?? now.toISOString())).date
      : null;

  const bars = new Map<string, Bar[]>();
  for (const symbol of new Set(working.map((w) => w.ticket.symbol))) {
    try {
      bars.set(symbol, completedBars(await provider.dailyBars(symbol), now));
    } catch (error) {
      if (!(error instanceof DataError)) throw error;
      result.skipped.push(`${symbol}: ${error.message}`);
    }
  }

  for (const { ticket } of working) {
    const series = bars.get(ticket.symbol);
    if (!series) continue;
    const session = series.find((b) => b.date > ticket.timeLimit.after);
    if (killedOn && (!session || session.date > killedOn)) {
      await adapter.cancel(ticket);
      ledger.cancelTicket(ticket.id, "kill switch");
      result.cancelled.push(ticket.id);
      continue;
    }
    const settled = await adapter.settle(ticket, series);
    if (!settled) continue;
    ledger.settleTicket(settled);
    result.settled.push(settled);
  }
  return result;
}

/** The money gate's scorecard, read from settled paper tickets. */
export interface GateScore {
  /** Filled paper trades the gate needs. */
  needed: number;
  /** Tickets that filled and were played out. */
  trades: number;
  /** Tickets that never filled (no fill or expired): logged, but not trades. */
  unfilled: number;
  cancelled: number;
  working: number;
  avgR: number | null;
  /** A cautious floor for avgR: the 5th percentile of 2,000 resampled averages. */
  avgRFloor: number | null;
  /** Average R with every cost charged twice: slippage and commission are guesses, so test a worse one. */
  avgRDoubleCost: number | null;
  totalR: number;
  pnl: number;
  winRate: number | null;
  /** Deepest fall from a high, as % of the account, over the paper tickets in order. */
  maxDrawdownPct: number;
  /** Drawdown limit, from the Risk Desk's halt. */
  maxDrawdownAllowedPct: number;
  /** The paper account's return over the tickets' span, as % of the starting size. */
  returnPct: number | null;
  /** SPY's return over the same span: the close before the first ticket's session to the last trade's close. */
  spyReturnPct: number | null;
  passed: boolean;
  /** What is still missing, in words. Empty once passed. */
  missing: string[];
}

export function gateScore(
  allRows: readonly TicketRow[],
  config: DeskConfig,
  spy: readonly Bar[] | null = null,
  bucket: Bucket = "core",
): GateScore {
  // Only the morning plans count toward the money gate: intraday ideas and moonshots keep their own
  // records (bucketRecord). The same test run on another bucket gives that bucket's own verdict.
  const rows = allRows.filter((r) => bucketOf(r.ticket.proposalId) === bucket);
  const needed = executionSettings(config).gateTrades;
  const settled = rows
    .filter((r) => r.state === "settled" && r.result)
    .sort((a, b) => (a.result?.tradeDate ?? "").localeCompare(b.result?.tradeDate ?? ""));
  const filledRows = settled.filter((r) => r.result?.fill != null);
  const filled = filledRows.map((r) => r.result as TicketResult);
  const totalR = filled.reduce((s, r) => s + r.r, 0);
  const pnl = filled.reduce((s, r) => s + r.pnl, 0);

  let equity = config.account.size;
  let peak = equity;
  let maxDd = 0;
  for (const r of filled) {
    equity += r.pnl;
    peak = Math.max(peak, equity);
    maxDd = Math.max(maxDd, (peak - equity) / peak);
  }

  const trades = filled.length;
  const avgR = trades ? totalR / trades : null;
  const allowed = config.risk.drawdownHaltPct;
  const missing: string[] = [];
  if (trades < needed) missing.push(`${needed - trades} more filled paper trades`);
  if (avgR === null || avgR <= 0) missing.push("a positive average R after costs");
  // 50 trades is a small sample: the average could be luck, so its cautious floor has to clear zero too.
  const rs = filled.map((r) => r.r);
  const avgRFloor = bootstrapLowerMean(rs);
  if (trades >= needed && (avgRFloor === null || avgRFloor <= 0))
    missing.push("an average R whose cautious floor (5th percentile) is above zero, not just luck");
  const doubled = filledRows.map((row) => {
    const res = row.result as TicketResult;
    const t = row.ticket;
    const far = t.side === "long" ? t.entry.high : t.entry.low;
    const risk = Math.abs(far - t.stop);
    // The costs this ticket really paid, once more. Tickets from before they were kept are charged the
    // rate every paper trade pays at least (exec/paperCosts.ts), never the desk's lower base guess.
    const costs = res.costs ?? leastPaperCosts(config.costs);
    const slip = costs.slippageBps / 10_000;
    const minimum = t.quantity > 0 ? minimumTopUp(t.quantity, costs) / t.quantity : 0;
    const cost =
      ((res.fill ?? 0) + (res.exit ?? res.fill ?? 0)) * slip + 2 * costs.commissionPerShare + minimum;
    return risk > 0 ? res.r - cost / risk : res.r;
  });
  const avgRDoubleCost = trades ? doubled.reduce((a, b) => a + b, 0) / trades : null;
  if (avgRDoubleCost !== null && avgRDoubleCost <= 0 && avgR !== null && avgR > 0)
    missing.push("a positive average R even with costs doubled");
  if (maxDd * 100 >= allowed) missing.push(`drawdown under ${allowed}%`);

  // The bar to clear is the index: holding SPY over the same days, with no work at all.
  const returnPct = trades ? (pnl / config.account.size) * 100 : null;
  let spyReturnPct: number | null = null;
  const firstAfter = settled[0]?.ticket.timeLimit.after;
  const lastDate = settled.at(-1)?.result?.tradeDate;
  if (spy && firstAfter && lastDate) {
    const start = [...spy].reverse().find((b) => b.date <= firstAfter);
    const end = [...spy].reverse().find((b) => b.date <= lastDate);
    if (start && end && start.close > 0) spyReturnPct = (end.close / start.close - 1) * 100;
  }
  if (spyReturnPct === null) missing.push("a return above SPY's (no SPY prices to compare yet)");
  else if (returnPct === null || returnPct <= spyReturnPct)
    missing.push(`a return above SPY's ${spyReturnPct.toFixed(2)}% over the same days`);
  return {
    needed,
    trades,
    unfilled: settled.length - trades,
    cancelled: rows.filter((r) => r.state === "cancelled").length,
    working: rows.filter((r) => r.state === "working").length,
    avgR,
    avgRFloor: avgRFloor === null ? null : Math.round(avgRFloor * 1000) / 1000,
    avgRDoubleCost: avgRDoubleCost === null ? null : Math.round(avgRDoubleCost * 1000) / 1000,
    totalR: Math.round(totalR * 1000) / 1000,
    pnl: Math.round(pnl * 100) / 100,
    winRate: trades ? filled.filter((r) => r.pnl > 0).length / trades : null,
    maxDrawdownPct: Math.round(maxDd * 10_000) / 100,
    maxDrawdownAllowedPct: allowed,
    returnPct: returnPct === null ? null : Math.round(returnPct * 100) / 100,
    spyReturnPct: spyReturnPct === null ? null : Math.round(spyReturnPct * 100) / 100,
    passed: missing.length === 0,
    missing,
  };
}

export const GATE_BUCKETS: readonly Bucket[] = ["core", "intraday", "moonshot", "crypto", "futures"];

/** The gate's verdict for one bucket, as saved in the ledger under `gate:<bucket>`. */
export interface GateVerdict {
  bucket: Bucket;
  passed: boolean;
  trades: number;
  needed: number;
  avgR: number | null;
  avgRFloor: number | null;
  /** The New York date the verdict was worked out. */
  date: string;
  missing: string[];
}

/** The ledger key holding a bucket's gate verdict. Other programs (the IBKR bridge) read it. */
export const gateKey = (bucket: Bucket): string => `gate:${bucket}`;

/**
 * Works out the gate for every bucket and saves each verdict in the ledger, so the full test (not just
 * the trade count) is what anything downstream reads. Returns the verdicts.
 */
export function saveGateVerdicts(
  ledger: Pick<Ledger, "tickets" | "setState">,
  config: DeskConfig,
  spy: readonly Bar[] | null,
  now = new Date(),
): Record<Bucket, GateVerdict> {
  const rows = ledger.tickets();
  const date = newYorkNow(now).date;
  const out = {} as Record<Bucket, GateVerdict>;
  for (const bucket of GATE_BUCKETS) {
    const g = gateScore(rows, config, spy, bucket);
    const v: GateVerdict = {
      bucket,
      passed: g.passed,
      trades: g.trades,
      needed: g.needed,
      avgR: g.avgR === null ? null : Math.round(g.avgR * 1000) / 1000,
      avgRFloor: g.avgRFloor,
      date,
      missing: g.missing,
    };
    ledger.setState(gateKey(bucket), JSON.stringify(v));
    out[bucket] = v;
  }
  return out;
}

/** A bucket's saved gate verdict, or null when none was saved or it cannot be read. */
export function readGateVerdict(ledger: Pick<Ledger, "getState">, bucket: Bucket): GateVerdict | null {
  const raw = ledger.getState(gateKey(bucket));
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as GateVerdict;
    return typeof v.passed === "boolean" ? v : null;
  } catch {
    return null;
  }
}

/** One bucket's paper record, from its settled tickets: shown beside the gate, never part of it. */
export interface BucketRecord {
  bucket: Bucket;
  trades: number;
  working: number;
  avgR: number | null;
  pnl: number;
  winRate: number | null;
}

export function bucketRecord(rows: readonly TicketRow[], bucket: Bucket): BucketRecord {
  const mine = rows.filter((r) => bucketOf(r.ticket.proposalId) === bucket);
  const filled = mine
    .filter((r) => r.state === "settled" && r.result?.fill != null)
    .map((r) => r.result as TicketResult);
  const trades = filled.length;
  return {
    bucket,
    trades,
    working: mine.filter((r) => r.state === "working").length,
    avgR: trades ? Math.round((filled.reduce((s, r) => s + r.r, 0) / trades) * 1000) / 1000 : null,
    pnl: Math.round(filled.reduce((s, r) => s + r.pnl, 0) * 100) / 100,
    winRate: trades ? filled.filter((r) => r.pnl > 0).length / trades : null,
  };
}
