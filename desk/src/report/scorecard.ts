import { isRealFill, type MyFill, type TicketRow } from "../core/db.ts";

/** One alert you traded yourself, next to how the paper engine played the same ticket. */
export interface RealVsPaperRow {
  symbol: string;
  side: "long" | "short";
  date: string;
  paperR: number | null;
  /** Your result in R, using the ticket's own risk per share (far end of the range to the stop). */
  yourR: number | null;
  /** Your entry against the paper engine's fill, in dollars a share; positive means you paid more. */
  entryGap: number | null;
}

export interface RealVsPaper {
  rows: RealVsPaperRow[];
  /** Alerts with both your closed trade and a settled paper result. */
  compared: number;
  paperAvgR: number | null;
  yourAvgR: number | null;
  avgEntryGap: number | null;
  /** Every settled paper ticket, traded by you or not. */
  paperAll: { trades: number; avgR: number | null };
}

const avg = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);

/**
 * Your own fills beside the paper engine's on the same tickets. Private: Telegram and the CLI only.
 * IBKR paper fills are left out: they are a simulation too, not your money.
 */
export function realVsPaper(fills: readonly MyFill[], tickets: readonly TicketRow[]): RealVsPaper {
  const byAlert = new Map(tickets.map((t) => [t.ticket.alertId, t]));
  const rows: RealVsPaperRow[] = [];
  for (const f of fills.filter(isRealFill)) {
    const t = byAlert.get(f.alertId);
    if (!t) continue;
    const dir = t.ticket.side === "short" ? -1 : 1;
    const far = t.ticket.side === "long" ? t.ticket.entry.high : t.ticket.entry.low;
    const riskPerShare = Math.abs(far - t.ticket.stop);
    const paper = t.result;
    rows.push({
      symbol: t.ticket.symbol,
      side: t.ticket.side,
      date: paper?.tradeDate ?? t.ticket.timeLimit.session ?? t.ticket.timeLimit.after,
      paperR: paper && paper.fill !== null ? paper.r : null,
      yourR: f.exit === null || riskPerShare <= 0 ? null : (dir * (f.exit - f.entry)) / riskPerShare,
      entryGap: paper?.fill == null ? null : dir * (f.entry - paper.fill),
    });
  }
  const both = rows.filter((r) => r.paperR !== null && r.yourR !== null);
  const settled = tickets.filter((t) => t.result && t.result.fill !== null);
  return {
    rows,
    compared: both.length,
    paperAvgR: avg(both.map((r) => r.paperR as number)),
    yourAvgR: avg(both.map((r) => r.yourR as number)),
    avgEntryGap: avg(rows.flatMap((r) => (r.entryGap === null ? [] : [r.entryGap]))),
    paperAll: { trades: settled.length, avgR: avg(settled.map((t) => t.result?.r ?? 0)) },
  };
}

const r2 = (x: number | null) => (x === null ? "-" : `${x >= 0 ? "+" : ""}${x.toFixed(2)}R`);

/** The scorecard as a short phone message. */
export function scorecardText(s: RealVsPaper, gateTrades = 50): string {
  const lines = ["REAL vs PAPER (private: only you see this)"];
  if (s.rows.length === 0) {
    lines.push(
      'No real trades logged yet. After you tap "Paper trade it", reply to my "Your fill" question with your entry and exit, like "101.25 104.10".',
    );
  } else {
    lines.push(
      `Same alerts, both closed: ${s.compared}. You ${r2(s.yourAvgR)} a trade, paper ${r2(s.paperAvgR)}.`,
    );
    if (s.avgEntryGap !== null) {
      const gap = s.avgEntryGap;
      lines.push(
        `Your entries average $${Math.abs(gap).toFixed(2)} a share ${gap > 0 ? "worse" : "better"} than the paper fill.`,
      );
    }
    for (const r of s.rows.slice(-8)) {
      lines.push(`${r.date} ${r.symbol} ${r.side}: you ${r2(r.yourR)}, paper ${r2(r.paperR)}`);
    }
  }
  lines.push(`All paper tickets: ${s.paperAll.trades} settled, ${r2(s.paperAll.avgR)} a trade.`);
  const yours = s.rows.map((r) => r.yourR).filter((r): r is number => r !== null);
  if (yours.length) {
    // Each alert counts once: where you traded an alert the paper engine also filled, your result
    // replaces the paper one instead of being added beside it.
    const both = s.rows.filter((r) => r.yourR !== null && r.paperR !== null);
    const paperOnly = Math.max(0, s.paperAll.trades - both.length);
    const paperOnlyTotal =
      (s.paperAll.avgR ?? 0) * s.paperAll.trades - both.reduce((t, r) => t + (r.paperR as number), 0);
    const all = paperOnly + yours.length;
    const yourTotal = yours.reduce((a, b) => a + b, 0);
    lines.push(
      `Toward the ${gateTrades}-trade money gate: ${all} alerts (${paperOnly} paper + ${yours.length} of yours, each alert once), ${r2((paperOnlyTotal + yourTotal) / all)} a trade together; yours alone ${r2(yourTotal / yours.length)}.`,
    );
  }
  if (s.compared > 0 && s.compared < 20) {
    lines.push(
      `${s.compared} compared trades is too few to say whether you trade it better or worse than paper.`,
    );
  }
  return lines.join("\n");
}
