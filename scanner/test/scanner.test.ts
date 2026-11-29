import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { replay } from "../src/backtest.ts";
import { atr, sma } from "../src/indicators.ts";
import { alertKey, readJournal, writeJournal } from "../src/journal.ts";
import { completedBars } from "../src/market.ts";
import { simulateDay } from "../src/simulate.ts";
import { summarize } from "../src/stats.ts";
import { findSetup, positionSize } from "../src/strategy.ts";
import { type Bar, DEFAULT_SETTINGS, type Settings } from "../src/types.ts";

const S: Settings = { ...DEFAULT_SETTINGS, slippageBps: 0, minAvgVolume: 0 };
const bar = (date: string, open: number, high: number, low: number, close: number, volume = 2e6): Bar => ({
  date,
  open,
  high,
  low,
  close,
  volume,
});
const long = { side: "long" as const, entry: 100, stop: 98, target: 104, shares: 10 };
const short = { side: "short" as const, entry: 100, stop: 102, target: 96, shares: 10 };

/** n daily bars from 2024-01-01 whose closes follow `close(i)`, each with a 2-point range. */
function series(n: number, close: (i: number) => number): Bar[] {
  return Array.from({ length: n }, (_, i) => {
    const c = close(i);
    const d = new Date(Date.UTC(2024, 0, 1 + i)).toISOString().slice(0, 10);
    return bar(d, c - 0.2, c + 1, c - 1, c);
  });
}

test("indicators", () => {
  assert.equal(sma([1, 2, 3, 4], 2), 3.5);
  assert.equal(sma([1], 2), null);
  const flat = series(20, () => 50);
  assert.ok(Math.abs((atr(flat, 14) ?? 0) - 2) < 1e-9);
});

test("simulateDay: long outcomes", () => {
  assert.equal(simulateDay(long, bar("d", 99, 99.5, 97, 99), S).status, "no_fill");
  const target = simulateDay(long, bar("d", 99, 105, 98.5, 104.5), S);
  assert.equal(target.status, "target");
  assert.equal(target.r, 2);
  assert.equal(target.pnl, 40);
  const stop = simulateDay(long, bar("d", 99, 101, 97, 97.5), S);
  assert.equal(stop.status, "stop");
  assert.equal(stop.r, -1);
  const close = simulateDay(long, bar("d", 99, 102, 99, 101), S);
  assert.equal(close.status, "close");
  assert.equal(close.r, 0.5);
  // Opened above the entry: filled at the open, so the loss to the stop is larger than 1R.
  const gap = simulateDay(long, bar("d", 101, 101.5, 97.5, 98), S);
  assert.equal(gap.fill, 101);
  assert.equal(gap.r, -1.5);
  assert.equal(simulateDay(long, bar("d", 105, 106, 104, 105), S).status, "gap_skip");
});

test("simulateDay: a day touching both stop and target is a loss, or a win in the best case", () => {
  const both = bar("d", 99, 105, 97, 103);
  assert.equal(simulateDay(long, both, S).status, "stop");
  assert.equal(simulateDay(long, both, S, "best").status, "target");
  // Stop level touched but the close is above it, entry not filled at the open: the low may have come first.
  const dip = bar("d", 99, 101, 97, 100.5);
  assert.equal(simulateDay(long, dip, S).status, "stop");
  assert.equal(simulateDay(long, dip, S, "best").status, "close");
});

test("simulateDay: short mirrors long, and costs reduce R", () => {
  assert.equal(simulateDay(short, bar("d", 101, 101.5, 95, 96.5), S).status, "target");
  assert.equal(simulateDay(short, bar("d", 101, 103, 99, 102.5), S).r, -1);
  const costly = simulateDay(long, bar("d", 99, 102, 99, 101), {
    ...S,
    slippageBps: 10,
    commissionPerShare: 0.01,
  });
  assert.ok(costly.r < 0.5);
});

test("positionSize risks the set share of the account, without leverage", () => {
  assert.equal(positionSize(100, 98, S), 250); // $500 risk / $2
  assert.equal(positionSize(100, 99.99, S), 1000); // capped by cash
  assert.equal(positionSize(100, 100, S), 0);
});

test("findSetup: uptrend near its high gives a long breakout plan", () => {
  const bars = series(80, (i) => 50 + i * 0.5);
  const plan = findSetup("TEST", bars, S);
  assert.ok(plan);
  assert.equal(plan.side, "long");
  const last = bars.at(-1) as Bar;
  assert.ok(plan.entry > last.high);
  assert.ok(plan.stop < plan.entry && plan.target > plan.entry);
  assert.ok(Math.abs(plan.target - plan.entry - 2 * (plan.entry - plan.stop)) < 0.02);
  assert.equal(plan.basedOn, last.date);
});

test("findSetup: downtrend gives a short; flat, short history or cheap stocks give nothing", () => {
  assert.equal(
    findSetup(
      "T",
      series(80, (i) => 100 - i * 0.5),
      S,
    )?.side,
    "short",
  );
  assert.equal(
    findSetup(
      "T",
      series(80, () => 50),
      S,
    ),
    null,
  );
  assert.equal(
    findSetup(
      "T",
      series(30, (i) => 50 + i),
      S,
    ),
    null,
  );
  assert.equal(
    findSetup(
      "T",
      series(80, (i) => 1 + i * 0.01),
      S,
    ),
    null,
  );
  assert.equal(
    findSetup(
      "T",
      series(80, (i) => 100 - i * 0.5),
      { ...S, sides: ["long"] },
    ),
    null,
  );
});

test("replay plans only from earlier bars and caps alerts a morning", () => {
  const up = series(120, (i) => 50 + i * 0.5);
  const trades = replay(
    new Map([
      ["A", up],
      ["B", up],
      ["C", up],
    ]),
    { ...S, maxAlerts: 2 },
    "2024-03-01",
  );
  assert.ok(trades.length > 0);
  for (const t of trades) assert.ok(t.plan.basedOn < t.outcome.tradeDate);
  const perDay = new Map<string, number>();
  for (const t of trades) perDay.set(t.outcome.tradeDate, (perDay.get(t.outcome.tradeDate) ?? 0) + 1);
  assert.ok([...perDay.values()].every((n) => n <= 2));
});

test("summarize counts results and drawdown in date order", () => {
  const o = (tradeDate: string, r: number) => ({
    symbol: "A",
    side: "long",
    setup: "x",
    outcome: {
      tradeDate,
      status: r > 0 ? ("target" as const) : ("stop" as const),
      fill: 1,
      exit: 1,
      r,
      pnl: r * 100,
    },
  });
  const s = summarize([o("2024-01-03", -1), o("2024-01-01", 2), o("2024-01-02", -1)]);
  assert.equal(s.filled, 3);
  assert.equal(s.wins, 1);
  assert.equal(s.totalR, 0);
  assert.equal(s.maxDrawdownR, 2);
  assert.equal(s.profitFactor, 1);
});

test("journal round-trips, and the alert key ignores the scan time", () => {
  const dir = mkdtempSync(join(tmpdir(), "scanner-"));
  try {
    const path = join(dir, "nested", "journal.jsonl");
    assert.deepEqual(readJournal(path), []);
    const alert = {
      id: "x",
      createdAt: "t",
      symbol: "A",
      side: "long" as const,
      setup: "breakout",
      basedOn: "2024-01-01",
      entry: 1,
      stop: 0.9,
      target: 1.2,
      atr: 0.1,
      lastClose: 1,
      score: 1,
      shares: 1,
      reason: "",
    };
    writeJournal(path, [{ alert, outcome: null }]);
    assert.deepEqual(readJournal(path), [{ alert, outcome: null }]);
    const later = { ...alert, createdAt: "later" };
    assert.equal(alertKey(alert), alertKey(later));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("completedBars drops today's bar only while the session may still be trading", () => {
  const bars = [bar("2026-11-27", 1, 1, 1, 1), bar("2026-11-30", 1, 1, 1, 1)];
  assert.equal(completedBars(bars, new Date("2026-11-30T15:00:00Z")).length, 1); // 10:00 New York
  assert.equal(completedBars(bars, new Date("2026-11-30T22:00:00Z")).length, 2); // 17:00 New York
});
