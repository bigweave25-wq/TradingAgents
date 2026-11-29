import type { Summary } from "./stats.ts";

export function printSummary(title: string, s: Summary): void {
  const pct = (x: number | null) => (x === null ? "n/a" : `${(x * 100).toFixed(1)}%`);
  const num = (x: number | null, d = 2) => (x === null ? "n/a" : Number.isFinite(x) ? x.toFixed(d) : "∞");
  console.log(`${title}`);
  console.log(
    `  alerts ${s.alerts}, filled ${s.filled} (not filled ${s.noFill}, skipped on gaps ${s.gapSkip})\n` +
      `  targets ${s.targets}, stops ${s.stops}, closed at the close ${s.closes}\n` +
      `  win rate ${pct(s.winRate)}, average ${num(s.avgR)}R a trade, total ${num(s.totalR, 1)}R, ` +
      `profit factor ${num(s.profitFactor)}\n` +
      `  worst run (max drawdown) ${num(s.maxDrawdownR, 1)}R, best ${num(s.bestR)}R, worst ${num(s.worstR)}R\n` +
      `  paper P&L ${fmtMoney(s.pnl)}, max drawdown ${fmtMoney(-s.maxDrawdownPnl)}`,
  );
}

export function table(head: string[], rows: string[][]): void {
  const widths = head.map((h, i) => Math.max(h.length, ...rows.map((r) => (r[i] ?? "").length)));
  const line = (cells: string[]) =>
    cells.map((c, i) => (i < 3 ? c.padEnd(widths[i] ?? 0) : c.padStart(widths[i] ?? 0))).join("  ");
  console.log(line(head));
  console.log(widths.map((w) => "-".repeat(w)).join("  "));
  for (const r of rows) console.log(line(r));
}

export const fmtR = (r: number) => `${r >= 0 ? "+" : ""}${r.toFixed(2)}R`;
export const fmtMoney = (x: number) =>
  `${x < 0 ? "-" : ""}$${Math.abs(x).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
