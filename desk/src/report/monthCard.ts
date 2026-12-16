import type { Ledger } from "../core/db.ts";
import type { Bar, Outcome, Proposal } from "../core/types.ts";

/**
 * The monthly report card: ideas the code alone sent, ideas the AI team debated, and the top picks,
 * each against SPY over the same month. Aggregates only (no symbols), so the app may show it.
 */
export interface MonthIdea {
  p: Pick<Proposal, "id">;
  worst: Pick<Outcome, "r" | "fill" | "tradeDate">;
}

export interface MonthRow {
  label: string;
  trades: number;
  winRate: number | null;
  avgR: number | null;
  totalR: number;
}

export interface MonthCard {
  month: string;
  rows: MonthRow[];
  /** SPY's change over the month, in percent. */
  spyPct: number | null;
}

const round2 = (n: number) => Math.round(n * 100) / 100;

function row(label: string, ideas: readonly MonthIdea[]): MonthRow {
  const rs = ideas.filter((i) => i.worst.fill != null).map((i) => i.worst.r);
  const total = rs.reduce((a, b) => a + b, 0);
  return {
    label,
    trades: rs.length,
    winRate: rs.length ? Math.round((rs.filter((r) => r > 0).length / rs.length) * 100) : null,
    avgR: rs.length ? round2(total / rs.length) : null,
    totalR: round2(total),
  };
}

/** SPY's month: the last close before the month to the last close in it. */
export function spyMonthPct(spy: readonly Bar[], month: string): number | null {
  const before = [...spy].reverse().find((b) => b.date < `${month}-01`);
  const end = [...spy].reverse().find((b) => b.date.startsWith(month));
  return before && end && before.close > 0 ? round2((end.close / before.close - 1) * 100) : null;
}

export function monthCard(
  month: string,
  graded: readonly MonthIdea[],
  debated: ReadonlySet<string>,
  topIds: ReadonlySet<string>,
  spy: readonly Bar[] | null,
): MonthCard {
  const inMonth = graded.filter((g) => g.worst.tradeDate.startsWith(month));
  return {
    month,
    rows: [
      row(
        "Code only",
        inMonth.filter((g) => !debated.has(g.p.id)),
      ),
      row(
        "AI-debated",
        inMonth.filter((g) => debated.has(g.p.id)),
      ),
      row(
        "Top pick",
        inMonth.filter((g) => topIds.has(g.p.id)),
      ),
    ],
    spyPct: spy ? spyMonthPct(spy, month) : null,
  };
}

const r2 = (r: number | null) => (r === null ? "n/a" : `${r >= 0 ? "+" : ""}${r.toFixed(2)}R`);

export function monthCardText(c: MonthCard): string {
  const lines = [`📅 <b>Report card, ${c.month}</b> · paper only`];
  for (const r of c.rows)
    lines.push(
      r.trades
        ? `${r.label}: ${r.trades} trades, ${r.winRate}% won, average ${r2(r.avgR)}, total ${r2(r.totalR)}.`
        : `${r.label}: no filled trades.`,
    );
  lines.push(
    c.spyPct === null
      ? "SPY: no prices for the month."
      : `SPY: ${c.spyPct >= 0 ? "+" : ""}${c.spyPct}% for the month.`,
  );
  lines.push(
    "R is per trade risked; compare the groups with each other, and the desk's account against SPY in the app.",
  );
  return lines.join("\n");
}

/** The month before this date's month, YYYY-MM. */
export function lastMonth(today: string): string {
  const [y, m] = today.split("-").map(Number) as [number, number];
  return m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, "0")}`;
}

/** Whether the card for `month` ("2027-01") already reached the phone. */
export function monthCardSent(ledger: Pick<Ledger, "getState">, month: string): boolean {
  return ledger.getState(`monthcard:${month}`) !== null;
}

/** Marks the card for `month` sent: call only once the evening message carrying it went. */
export function markMonthCardSent(ledger: Pick<Ledger, "setState">, month: string): void {
  ledger.setState(`monthcard:${month}`, "sent");
}
