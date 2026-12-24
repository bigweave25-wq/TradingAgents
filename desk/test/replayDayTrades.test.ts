import assert from "node:assert/strict";
import { test } from "node:test";
import type { Bar } from "../src/core/types.ts";
import { replay } from "../src/lab/backtest.ts";
import { CONFIG, recipe, series } from "./helpers.ts";

/** Two years of steady uptrends with a daily wiggle, so the long breakout fires often. */
function market(): Map<string, Bar[]> {
  const wave = (base: number, slope: number) => (i: number) => base + i * slope + Math.sin(i / 3) * 2;
  return new Map([
    ["UP1", series(520, wave(50, 0.2), "2022-01-03")],
    ["UP2", series(520, wave(80, 0.25), "2022-01-03")],
    ["UP3", series(520, wave(30, 0.1), "2022-01-03")],
  ]);
}

test("replay keeps the live limit on day trades open at once; a held trade doesn't count toward it", () => {
  const five = new Map([...market(), ...[...market()].map(([s, b]) => [`${s}b`, b] as [string, Bar[]])]);
  const most = (hold: number, maxOpenDayTrades?: number) => {
    const risk = {
      ...CONFIG.risk,
      maxAlertsPerDay: 5,
      maxOpenTrades: 5,
      ...(maxOpenDayTrades ? { maxOpenDayTrades } : {}),
    };
    const r = recipe("long", hold > 1 ? { holdDays: hold } : {});
    const perDay = new Map<string, number>();
    for (const t of replay(r, five, { ...CONFIG, risk }, "2023-01-01", "2023-12-29"))
      perDay.set(t.proposal.basedOn, (perDay.get(t.proposal.basedOn) ?? 0) + 1);
    return Math.max(...perDay.values());
  };
  assert.equal(most(1, 2), 2);
  assert.equal(most(1), 2, "unset: the blueprint's two");
  assert.ok(most(1, 5) > 2, "the days do offer more");
  assert.ok(most(3, 2) > 2);
});
