import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ConfigError, loadConfig } from "../src/core/config.ts";
import { Ledger } from "../src/core/db.ts";
import type { DeskConfig } from "../src/core/types.ts";
import {
  type Costs,
  commissionDollars,
  type GradePlan,
  gradeDay,
  gradeHold,
  minimumTopUp,
} from "../src/engine/grade.ts";
import { gradeMinutes, type MinuteBar } from "../src/engine/gradeMinutes.ts";
import { paperCosts } from "../src/exec/paperCosts.ts";
import { gradingCosts } from "../src/flow/review.ts";
import { backtest, costLine, costPerTrade, replay } from "../src/lab/backtest.ts";
import { harshCosts } from "../src/lab/lab.ts";
import { bar, CONFIG, fakeProvider, recipe, series } from "./helpers.ts";

// IBKR Pro tiered charges at least about $0.35 an order. A ticket is up to two brackets (one per half),
// each an order in and an order out: a filled ticket pays the minimum up to four times.

const FREE: Costs = { slippageBps: 0, commissionPerShare: 0 };
const MIN: Costs = { ...FREE, commissionMinPerOrder: 0.35 };
const PLAN: GradePlan = {
  side: "long",
  entryLow: 99,
  entryHigh: 100,
  stop: 98,
  target1: 104,
  target2: 106,
  shares: 10,
};
const DAY = bar("2024-03-04", 99.5, 107, 99, 105);

test("commission: each order in and out pays at least the minimum, one bracket per half", () => {
  assert.equal(commissionDollars(10, MIN), 1.4, "two brackets of 5: four orders");
  assert.equal(commissionDollars(1, MIN), 0.7, "one share is one bracket: two orders");
  assert.equal(commissionDollars(0, MIN), 0);
  assert.equal(commissionDollars(10, FREE), 0);
  // Over the minimum, the per-share rate wins: 2 halves of 200 at a cent a share, in and out.
  assert.equal(commissionDollars(400, { ...MIN, commissionPerShare: 0.01 }), 8);
});

test("a graded trade pays the per-order minimum in dollars and in R", () => {
  const free = gradeDay("p", PLAN, DAY, FREE);
  const paid = gradeDay("p", PLAN, DAY, MIN);
  assert.equal(free.status, "target2");
  assert.equal(Math.round((free.pnl - paid.pnl) * 100) / 100, 1.4);
  // Risk is $2 a share on 10 shares: $1.40 is 0.07R.
  assert.equal(Math.round((free.r - paid.r) * 1000) / 1000, 0.07);
  // A multi-day hold and the minute grader charge it too.
  const days = [DAY, bar("2024-03-05", 105, 105.5, 104, 105), bar("2024-03-06", 105, 105.2, 104.5, 105)];
  const held = gradeHold("p", { ...PLAN, target2: 200 }, days, MIN, "worst", 3);
  const heldFree = gradeHold("p", { ...PLAN, target2: 200 }, days, FREE, "worst", 3);
  assert.equal(Math.round((heldFree.pnl - held.pnl) * 100) / 100, 1.4);
  const minutes: MinuteBar[] = [
    { t: "2024-03-04T14:30:00Z", open: 99.5, high: 100, low: 99.4, close: 99.8 },
    { t: "2024-03-04T14:31:00Z", open: 99.8, high: 104.5, low: 99.7, close: 104.2 },
    { t: "2024-03-04T14:32:00Z", open: 104.2, high: 106.5, low: 104, close: 106.2 },
  ];
  const outBy = new Date("2024-03-04T20:45:00Z");
  const m = gradeMinutes("p", PLAN, minutes, outBy, MIN);
  const mFree = gradeMinutes("p", PLAN, minutes, outBy, FREE);
  assert.ok(m && mFree && m.fill !== null);
  assert.equal(Math.round((mFree.pnl - m.pnl) * 100) / 100, 1.4);
  // No fill, no orders, nothing to pay.
  const missed = gradeDay("p", PLAN, bar("2024-03-04", 97, 98.5, 96, 97), MIN);
  assert.equal(missed.status, "no_fill");
  assert.equal(missed.pnl, 0);
});

test("paper grading and the lab's harsh costs keep the stock minimum; crypto pays none", () => {
  const p = { side: "long" as const, lastClose: 100, avgVolume: 1e7, why: "x" };
  assert.equal(paperCosts(MIN, p).commissionMinPerOrder, 0.35);
  assert.equal(harshCosts("large", MIN)({ ...p } as never, 1).commissionMinPerOrder, 0.35);
  assert.equal(harshCosts("crypto", MIN)({ ...p } as never, 1).commissionMinPerOrder, undefined);
  const config = { costs: MIN };
  assert.equal(gradingCosts("AAPL", config).commissionMinPerOrder, 0.35);
  assert.equal(gradingCosts("BTC/USD", config).commissionMinPerOrder, undefined);
});

test("a short's borrow never waives the per-order minimum: shorts pay the commission longs pay", () => {
  // A large-cap short at $100 held a day: borrow is about $0.006 a share, so 125 shares an order would
  // pass the $0.35 minimum if borrow counted as commission.
  const p = { lastClose: 100, avgVolume: 1e7, why: "x" };
  const long = harshCosts("large", MIN)({ ...p, side: "long" } as never, 1);
  const short = harshCosts("large", MIN)({ ...p, side: "short" } as never, 1);
  assert.ok(short.commissionPerShare > 0.0028, "the short pays borrow");
  assert.equal(minimumTopUp(250, long), 1.4);
  assert.equal(minimumTopUp(250, short), 1.4, "four orders at the $0.35 minimum, whatever the borrow");
  assert.equal(commissionDollars(250, short), 1.4);
  const paper = paperCosts(MIN, { ...p, side: "short" });
  assert.equal(minimumTopUp(250, paper), 1.4, "paper grading charges it too");
  // Graded: the short costs its borrow plus the same commission as the long, not borrow alone.
  const plan: GradePlan = { ...PLAN, shares: 250 };
  const flat = (costs: Costs) => gradeDay("p", plan, DAY, costs).pnl;
  const borrow = 2 * (short.commissionPerShare - (short.brokerCommissionPerShare ?? 0)) * 250;
  assert.equal(Math.round((flat(long) - flat(short)) * 100) / 100, Math.round(borrow * 100) / 100);
});

test("desk.json sets the per-order minimum, and a bad one is refused", () => {
  const desk = loadConfig();
  assert.equal(desk.costs.commissionMinPerOrder, 0.35);
  const dir = mkdtempSync(join(tmpdir(), "fee-"));
  const path = join(dir, "desk.json");
  writeFileSync(path, JSON.stringify({ ...desk, costs: { ...desk.costs, commissionMinPerOrder: -1 } }));
  assert.throws(() => loadConfig(path), ConfigError);
});

test("the backtest prints what costs take from a filled trade, in R", () => {
  const config: DeskConfig = {
    ...CONFIG,
    costs: { slippageBps: 5, commissionPerShare: 0, commissionMinPerOrder: 0.35 },
  };
  const data = new Map([
    ["UP1", series(140, (i) => 50 + i * 0.5)],
    ["UP2", series(140, (i) => 60 + i * 0.55)],
  ]);
  const trades = replay(recipe("long"), data, config, "2024-04-01");
  const cost = costPerTrade(trades, config.costs);
  assert.ok(cost && cost.filled > 0);
  assert.ok(cost.commissionR > 0, "the minimum shows up in R");
  assert.ok(cost.commission >= 0.7 && cost.commission <= 1.4 + 1e-9);
  const line = costLine(cost, config.costs);
  assert.match(
    line,
    /^costs a filled trade: \d\.\d{3}R on average \(slippage \d\.\d{3}R, commission \d\.\d{3}R: \$\d\.\d\d, at least \$0\.35 an order/,
  );
  // The replay grades with the minimum: the same trades without it come out better by exactly the fee.
  const free = replay(
    recipe("long"),
    data,
    { ...config, costs: { ...config.costs, commissionMinPerOrder: 0 } },
    "2024-04-01",
  );
  const filled = trades.findIndex((t) => t.worst.fill !== null);
  const a = trades[filled];
  const b = free[filled];
  assert.ok(a && b);
  assert.equal(
    Math.round((b.worst.pnl - a.worst.pnl) * 100) / 100,
    commissionDollars(a.shares, config.costs),
  );
});

test("desk backtest prints the cost per trade in R for each recipe", async () => {
  const config: DeskConfig = {
    ...CONFIG,
    costs: { slippageBps: 5, commissionPerShare: 0, commissionMinPerOrder: 0.35 },
  };
  const data = new Map([
    ["UP1", series(140, (i) => 50 + i * 0.5)],
    ["UP2", series(140, (i) => 60 + i * 0.55)],
  ]);
  const lines: string[] = [];
  const log = console.log;
  console.log = (...args: unknown[]) => lines.push(args.join(" "));
  const ledger = new Ledger(":memory:");
  try {
    await backtest({
      recipes: [recipe("long")],
      config,
      provider: fakeProvider(data),
      ledger,
      symbols: ["UP1", "UP2"],
      from: "2024-04-01",
    });
  } finally {
    console.log = log;
    ledger.close();
  }
  const out = lines.join("\n");
  assert.match(out, /commission \$0\.00 a share with a \$0\.35 minimum an order/);
  assert.match(
    out,
    /costs a filled trade: \d\.\d{3}R on average \(slippage \d\.\d{3}R, commission 0\.0\d\dR/,
  );
});
