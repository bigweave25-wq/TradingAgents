import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { isRealFill, Ledger, type MyFill, type TicketRow } from "../src/core/db.ts";
import type { OrderTicket } from "../src/exec/ticket.ts";
import { washSaleHit } from "../src/flow/washSale.ts";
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

test("IBKR paper fills have their own source and stay out of the real-vs-paper, gate and wash-sale lines", () => {
  const dir = mkdtempSync(join(tmpdir(), "fills-"));
  try {
    // A ledger from before the source column: its fills were all Telegram replies.
    const path = join(dir, "desk.db");
    const old = new DatabaseSync(path);
    old.exec(
      "CREATE TABLE my_fills (alert_id TEXT PRIMARY KEY, entry REAL NOT NULL, exit REAL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)",
    );
    old.exec(
      "INSERT INTO my_fills VALUES ('alert:2024-07-12:AAPL:x', 100.75, 103.75, '2024-07-15T15:00:00Z', '2024-07-15T20:00:00Z')",
    );
    old.close();
    const ledger = new Ledger(path);
    try {
      assert.equal(ledger.myFills()[0]?.source, "telegram", "old rows default to your replies");
      ledger.saveMyFill("alert:2024-07-12:TSLA:x", 100, 101, "ibkr-paper");
      // A paper fill never replaces a real one; a real reply replaces a paper one.
      ledger.saveMyFill("alert:2024-07-12:AAPL:x", 90, 91, "ibkr-paper");
      assert.equal(ledger.myFills().find((f) => f.alertId.includes("AAPL"))?.entry, 100.75);
      const fills = ledger.myFills();
      assert.deepEqual(
        fills.map((f) => [f.alertId.split(":")[2], f.source, isRealFill(f)]),
        [
          ["AAPL", "telegram", true],
          ["TSLA", "ibkr-paper", false],
        ],
      );
      const s = realVsPaper(fills, [row("AAPL", "long", 1.5, 100.5), row("TSLA", "short", -1, 100.2)]);
      assert.deepEqual(
        s.rows.map((r) => r.symbol),
        ["AAPL"],
        "the IBKR paper fill is not one of your trades",
      );
      assert.match(scorecardText(s), /2 alerts \(1 paper \+ 1 of yours, each alert once\)/);
      // A paper loss is not a sale for taxes: no wash-sale warning.
      const loss = { fill: { ...(fills[1] as MyFill), exit: 99, updatedAt: "2024-07-15T15:00:00Z" } };
      assert.equal(
        washSaleHit("TSLA", [{ ...loss, symbol: "TSLA", side: "long" }], new Date("2024-07-20T00:00:00Z")),
        null,
      );
      const real = { ...loss.fill, source: "telegram" as const };
      assert.ok(
        washSaleHit("TSLA", [{ fill: real, symbol: "TSLA", side: "long" }], new Date("2024-07-20T00:00:00Z")),
      );
      ledger.saveMyFill("alert:2024-07-12:TSLA:x", 100.1, 100.9);
      assert.equal(ledger.myFills().find((f) => f.alertId.includes("TSLA"))?.source, "telegram");
    } finally {
      ledger.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
