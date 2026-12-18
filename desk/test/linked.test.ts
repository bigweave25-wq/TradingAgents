import assert from "node:assert/strict";
import { test } from "node:test";
import { Ledger } from "../src/core/db.ts";
import type { Bar } from "../src/core/types.ts";
import { carriedPositions, correlation, dropClones, LINKED, linkedTo } from "../src/risk/linked.ts";
import { bar } from "./helpers.ts";

// Closes that wiggle with `wave`, on the same weekdays.
const walk = (wave: (i: number) => number, n = 80): Bar[] => {
  const out: Bar[] = [];
  let c = 100;
  for (let i = 0; i < n; i++) {
    c *= 1 + wave(i);
    const d = new Date(Date.UTC(2024, 0, 1 + i)).toISOString().slice(0, 10);
    out.push(bar(d, c, c + 1, c - 1, c));
  }
  return out;
};
const A = walk((i) => 0.02 * Math.sin(i * 1.3));
const B = walk((i) => 0.021 * Math.sin(i * 1.3) + 0.002 * Math.cos(i * 0.7));
const C = walk((i) => 0.02 * Math.sin(i * 2.9 + 1));
const bars = new Map([
  ["NVDA", A],
  ["AMD", B],
  ["XOM", C],
]);
const noSector = () => null;

test("correlation is high for stocks that move together and needs enough shared sessions", () => {
  assert.ok((correlation(A, B) ?? 0) > 0.95);
  assert.ok(Math.abs(correlation(A, C) ?? 1) < 0.5);
  assert.equal(correlation(A.slice(0, LINKED.minSessions - 5), B), null);
});

test("a new trade on the same side as a linked open one is refused, the opposite side is not", () => {
  const open = [{ symbol: "NVDA", side: "long" as const }];
  assert.match(
    linkedTo({ symbol: "AMD", side: "long" }, open, bars, noSector) ?? "",
    /moves with open NVDA long/,
  );
  assert.equal(linkedTo({ symbol: "AMD", side: "short" }, open, bars, noSector), null, "a hedge is fine");
  assert.equal(linkedTo({ symbol: "XOM", side: "long" }, open, bars, noSector), null);
});

test("the same sector lowers the bar to a 0.6 correlation", () => {
  const D = walk((i) => 0.02 * Math.sin(i * 1.3) + 0.018 * Math.sin(i * 3.7));
  const c = correlation(A, D) ?? 0;
  assert.ok(c >= 0.6 && c < 0.8, `fixture correlation ${c}`);
  const m = new Map([...bars, ["AVGO", D]]);
  const open = [{ symbol: "NVDA", side: "long" as const }];
  assert.equal(linkedTo({ symbol: "AVGO", side: "long" }, open, m, noSector), null);
  const sector = (s: string) => (s === "NVDA" || s === "AVGO" ? "36" : null);
  assert.match(linkedTo({ symbol: "AVGO", side: "long" }, open, m, sector) ?? "", /same sector as open NVDA/);
});

test("carried positions are alerted multi-day ideas not graded yet", () => {
  const ledger = new Ledger(":memory:");
  const p = (id: string, recipeId: string, basedOn: string, symbol: string) => ({
    id,
    runId: "r",
    recipeId,
    agent: "a",
    symbol,
    side: "long" as const,
    basedOn,
    entryLow: 10,
    entryHigh: 10.1,
    stop: 9,
    target1: 12,
    target2: 13,
    atr: 1,
    lastClose: 10,
    avgVolume: 1e6,
    score: 1,
    why: "t",
  });
  ledger.addProposal(p("1", "swing", "2024-01-02", "NVDA"), 10, "alerted");
  ledger.addProposal(p("2", "day", "2024-01-02", "AMD"), 10, "alerted");
  ledger.addProposal(p("3", "swing", "2024-01-02", "XOM"), 10, "shadow");
  const hold = (id: string) => (id === "swing" ? 5 : 1);
  assert.deepEqual(carriedPositions(ledger, "2024-01-03", hold), [{ symbol: "NVDA", side: "long" }]);
});

test("clones: one rule on one side of funds moving as one keeps only the first idea", () => {
  const funds = new Map([
    ["SPY", A],
    ["VOO", A],
    ["IVV", B],
    ["XOM", C],
  ]);
  const idea = (symbol: string, side: "long" | "short" = "short", recipeId = "open-atr") => ({
    symbol,
    side,
    recipeId,
  });
  const { kept, dropped } = dropClones(
    [idea("SPY"), idea("VOO"), idea("IVV"), idea("XOM"), idea("VOO", "long"), idea("IVV", "short", "other")],
    funds,
  );
  assert.deepEqual(
    kept.map((i) => `${i.symbol} ${i.side} ${i.recipeId}`),
    ["SPY short open-atr", "XOM short open-atr", "VOO long open-atr", "IVV short other"],
  );
  assert.deepEqual(
    dropped.map((d) => `${d.idea.symbol}->${d.of}`),
    ["VOO->SPY", "IVV->SPY"],
  );
});

test("clones: an idea without enough prices to measure is kept", () => {
  const { kept } = dropClones(
    [
      { symbol: "SPY", side: "short" as const, recipeId: "r" },
      { symbol: "NEW", side: "short" as const, recipeId: "r" },
    ],
    new Map([
      ["SPY", A],
      ["NEW", A.slice(0, LINKED.minSessions - 5)],
    ]),
  );
  assert.equal(kept.length, 2);
});
