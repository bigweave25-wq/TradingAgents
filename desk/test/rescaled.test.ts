import assert from "node:assert/strict";
import { test } from "node:test";
import { Ledger } from "../src/core/db.ts";
import type { Bar, Proposal } from "../src/core/types.ts";
import { rescaled, review } from "../src/flow/review.ts";
import { bar, CONFIG, fakeProvider } from "./helpers.ts";

const PLAN: Proposal = {
  id: "p1",
  runId: "r",
  recipeId: "swing",
  agent: "wes",
  symbol: "DIV",
  side: "long",
  basedOn: "2026-12-07",
  entryLow: 50.1,
  entryHigh: 50.6,
  stop: 48.6,
  target1: 54.6,
  target2: 56.6,
  atr: 1,
  lastClose: 50,
  avgVolume: 1e7,
  score: 1,
  why: "test",
};
/** What really traded: the plan fills on day one by six cents and runs, never touching its stop. */
const TRADED = [
  bar("2026-12-07", 49.5, 50.2, 49.2, 50),
  bar("2026-12-08", 49.8, 50.16, 49.6, 50.1),
  bar("2026-12-09", 50.1, 51, 50, 50.9),
  bar("2026-12-10", 50.9, 51.6, 50.8, 51.5),
];
const times = (bars: Bar[], k: number, before: string): Bar[] =>
  bars.map((b) =>
    b.date < before ? { ...b, open: b.open * k, high: b.high * k, low: b.low * k, close: b.close * k } : b,
  );

async function grade(bars: Bar[], hold = 3, plan: Partial<Proposal> = {}) {
  const ledger = new Ledger(":memory:");
  ledger.addProposal({ ...PLAN, ...plan }, 100, "shadow");
  const now = new Date("2026-12-11T23:00:00Z");
  const got = await review(ledger, CONFIG, fakeProvider(new Map([["DIV", bars]])), now, null, () => hold);
  return got.graded[0]?.worst;
}

test("a dividend during the hold no longer turns a filled winner into a trade that never filled", async () => {
  const plain = await grade(TRADED);
  assert.equal(plain?.status, "close");
  assert.ok((plain?.r ?? 0) > 0);
  // An $0.80 dividend on Dec 10: every price before it is now quoted 1.6% lower, and the price drops with it.
  const paid = TRADED.map((b) =>
    b.date >= "2026-12-10"
      ? { ...b, open: b.open - 0.8, high: b.high - 0.8, low: b.low - 0.8, close: b.close - 0.8 }
      : b,
  );
  const o = await grade(times(paid, 1 - 0.8 / 50.9, "2026-12-10"));
  assert.equal(o?.status, "close");
  assert.ok(Math.abs((o?.r ?? 0) - (plain?.r ?? 0)) < 0.03, `${o?.r} against ${plain?.r}`);
  assert.equal(o?.fill, plain?.fill, "the fill is given on the plan's own scale");
});

test("a split during the hold grades the same trade, in shares and in dollars", async () => {
  const plain = await grade(TRADED);
  // 2-for-1 on Dec 9: every later price is half, and so is every earlier one in the adjusted history.
  const o = await grade(times(TRADED, 0.5, "9999"));
  assert.equal(o?.r, plain?.r);
  assert.equal(o?.pnl, plain?.pnl);
  assert.equal(o?.exit, plain?.exit);
});

test("a one-session trade follows a split but not a dividend, and small differences are left alone", () => {
  const scaled = (k: number) => times(TRADED, k, "2026-12-08");
  assert.equal(rescaled(PLAN, TRADED, 3), 1);
  assert.equal(rescaled(PLAN, scaled(1.001), 3), 1, "two readings of one close");
  assert.ok(Math.abs(rescaled(PLAN, scaled(0.984), 3) - 0.984) < 1e-9);
  assert.equal(rescaled(PLAN, scaled(0.984), 1), 1);
  assert.equal(rescaled(PLAN, scaled(0.5), 1), 0.5);
  assert.equal(rescaled({ ...PLAN, symbol: "BTC/USD" }, scaled(0.5), 3), 1);
  assert.equal(
    rescaled(PLAN, TRADED.slice(1), 3),
    1,
    "without the plan's own day there is nothing to compare",
  );
});
