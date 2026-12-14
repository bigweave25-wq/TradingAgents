import assert from "node:assert/strict";
import test from "node:test";
import type { MyFill, TicketRow } from "../src/core/db.ts";
import type { OrderTicket } from "../src/exec/ticket.ts";
import { realVsPaper, scorecardText } from "../src/report/scorecard.ts";

function row(symbol: string, side: "long" | "short", r: number | null, fill: number | null): TicketRow {
  const ticket = {
    alertId: `alert:2024-07-12:${symbol}:x`,
    symbol,
    side,
    entry: { at: "open", low: 100, high: 101 },
    stop: side === "long" ? 99 : 102,
    timeLimit: { after: "2024-07-12", session: "2024-07-15", outBy: "13:45", timezone: "MT" },
  } as unknown as OrderTicket;
  return {
    ticket,
    adapter: "paper",
    state: r === null ? "working" : "settled",
    result:
      r === null
        ? null
        : { ticketId: "t", tradeDate: "2024-07-15", status: "close", fill, exit: null, r, pnl: 0 },
    note: null,
  };
}
const fill = (symbol: string, entry: number, exit: number | null): MyFill => ({
  alertId: `alert:2024-07-12:${symbol}:x`,
  entry,
  exit,
  createdAt: "2024-07-15T15:00:00Z",
});

test("your trades sit beside the paper results on the same alerts", () => {
  const tickets = [
    row("AAPL", "long", 1.5, 100.5),
    row("TSLA", "short", -1, 100.2),
    row("AMD", "long", 2, 100),
  ];
  const s = realVsPaper([fill("AAPL", 100.75, 103.75), fill("TSLA", 100, 101), fill("NOPE", 5, 6)], tickets);
  assert.equal(s.rows.length, 2, "a fill with no ticket is left out");
  assert.equal(s.compared, 2);
  // AAPL: risk a share is 101 - 99 = 2; you made 3, so +1.5R. TSLA short: risk 2, lost 1, so -0.5R.
  assert.deepEqual(
    s.rows.map((r) => [r.symbol, r.yourR, r.paperR]),
    [
      ["AAPL", 1.5, 1.5],
      ["TSLA", -0.5, -1],
    ],
  );
  assert.equal(s.yourAvgR, 0.5);
  assert.equal(s.paperAvgR, 0.25);
  // You paid 0.25 more on AAPL and shorted 0.20 lower on TSLA: both worse than paper.
  assert.ok(Math.abs((s.avgEntryGap ?? 0) - 0.225) < 1e-9);
  assert.deepEqual(s.paperAll, { trades: 3, avgR: 2.5 / 3 });
  const text = scorecardText(s);
  assert.match(text, /^REAL vs PAPER \(private/);
  assert.match(text, /You \+0\.50R a trade, paper \+0\.25R/);
  assert.match(text, /\$0\.23 a share worse/);
  assert.match(text, /2024-07-15 TSLA short: you -0\.50R, paper -1\.00R/);
  assert.match(text, /too few to say/);
});

test("an open trade counts once it has an exit", () => {
  const s = realVsPaper([fill("AAPL", 100.75, null)], [row("AAPL", "long", null, null)]);
  assert.equal(s.compared, 0);
  assert.equal(s.rows[0]?.yourR, null);
  assert.match(scorecardText(realVsPaper([], [])), /No real trades logged yet/);
});
