import assert from "node:assert/strict";
import { test } from "node:test";
import { TOO_GOOD, tooGood } from "../src/lab/tooGood.ts";

const t = (r: number, pnl = r * 100) => ({ r, pnl });
const many = (n: number, x: { r: number; pnl: number }) => Array.from({ length: n }, () => x);

test("an ordinary record is not flagged", () => {
  assert.equal(tooGood([...many(12, t(1.5)), ...many(13, t(-1))]), null);
});

test("too few trades say nothing", () => {
  assert.equal(tooGood(many(TOO_GOOD.minTrades - 1, t(2))), null);
});

test("a 75%+ win rate is flagged", () => {
  assert.match(tooGood([...many(16, t(0.5)), ...many(4, t(-1))]) ?? "", /wins 80% of 20 trades/);
});

test("a profit factor over 3 is flagged", () => {
  assert.match(tooGood([...many(10, t(4)), ...many(12, t(-1))]) ?? "", /makes 3\.3 times what it loses/);
});

test("money made only on the biggest positions is flagged", () => {
  const big = many(6, { r: 1, pnl: 1000 });
  const small = [...many(8, { r: 1, pnl: 100 }), ...many(10, { r: -1, pnl: -100 })];
  assert.match(tooGood([...big, ...small]) ?? "", /only on its biggest positions/);
});
