import assert from "node:assert/strict";
import { test } from "node:test";
import type { Bar } from "../src/core/types.ts";
import { inPlay, inPlayTag } from "../src/engine/inPlay.ts";
import { settledCashLine } from "../src/risk/settled.ts";

const flat = (n: number, close = 100, range = 2): Bar[] =>
  Array.from({ length: n }, (_, i) => ({
    date: `2026-11-${String(i + 1).padStart(2, "0")}`,
    open: close,
    high: close + range / 2,
    low: close - range / 2,
    close,
    volume: 1_000_000,
  }));

test("a 3% gap puts a stock in play", () => {
  const p = inPlay(flat(20), { open: 103, close: 103 });
  assert.ok(p?.inPlay);
  assert.equal(inPlayTag(p as NonNullable<typeof p>), "in play (gap +3.0%, +1.5 ATR)");
});

test("a move of one ATR with no gap is in play; a quiet day is not", () => {
  assert.ok(inPlay(flat(20), { open: 100.5, close: 102.2 })?.inPlay);
  assert.equal(inPlay(flat(20), { open: 100.5, close: 101 })?.inPlay, false);
});

test("a gap down counts too, and too few bars leaves ATR out", () => {
  const p = inPlay(flat(5), { open: 97, close: 97.5 });
  assert.ok(p?.inPlay);
  assert.equal(p?.atrMove, null);
  assert.equal(inPlayTag(p as NonNullable<typeof p>), "in play (gap -3.0%)");
  assert.equal(inPlay([], { open: 1, close: 1 }), null);
});

test("settled-cash line sizes at the far end of the entry and warns about good-faith violations", () => {
  const line = settledCashLine(12, 50.26) ?? "";
  assert.match(line, /\$604 of settled cash/);
  assert.match(line, /good-faith violation/);
  assert.equal(settledCashLine(0, 50), null);
});
