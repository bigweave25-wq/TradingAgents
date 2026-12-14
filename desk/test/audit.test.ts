// Regression tests for bugs found in the December audit.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Ledger } from "../src/core/db.ts";
import type { Bar, Proposal } from "../src/core/types.ts";
import type { MinuteBarsProvider } from "../src/data/alpaca.ts";
import { alpacaDaily, withFallback } from "../src/data/alpacaDaily.ts";
import { DataError } from "../src/data/provider.ts";
import { gradeDay } from "../src/engine/grade.ts";
import { review } from "../src/flow/review.ts";
import { CONFIG, fakeProvider } from "./helpers.ts";

const KEYS = { keyId: "k", secret: "s" };
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const noWait = async () => {};

function intradayIdea(): Proposal {
  return {
    id: "2026-12-10:AAA:rico-breakout-long@x~intraday",
    runId: "run",
    recipeId: "rico-breakout-long@x~intraday",
    agent: "rico",
    symbol: "AAA",
    side: "long",
    basedOn: "2026-12-10",
    entryLow: 101.15,
    entryHigh: 101.45,
    stop: 98.15,
    target1: 107.5,
    target2: 110,
    atr: 3,
    lastClose: 100,
    avgVolume: 5e6,
    score: 1,
    why: "test",
  };
}

const day = (date: string, o: number, h: number, l: number, c: number): Bar => ({
  date,
  open: o,
  high: h,
  low: l,
  close: c,
  volume: 5e6,
});

test("an intraday idea is graded on the minutes after its alert, not the whole day", async () => {
  const ledger = new Ledger(":memory:");
  const p = intradayIdea();
  ledger.addProposal(p, 10, "shadow");
  // Spotted at 14:00 New York (19:00 UTC); the day's low of 97 came earlier, in the morning.
  ledger.db.prepare("UPDATE proposals SET created_at = ? WHERE id = ?").run("2026-12-11T19:00:00.000Z", p.id);
  const data = new Map([
    ["AAA", [day("2026-12-10", 99, 100, 98, 100), day("2026-12-11", 100, 111, 97, 110)]],
  ]);
  const minute = (t: string, o: number, h: number, l: number, c: number) => ({
    t,
    open: o,
    high: h,
    low: l,
    close: c,
  });
  const minutes: MinuteBarsProvider = {
    name: "fake",
    minuteBars: async () => [
      minute("2026-12-11T15:00:00Z", 99, 99, 97, 98), // before the alert: below the stop
      minute("2026-12-11T19:05:00Z", 101, 101.5, 100.5, 101.4),
      minute("2026-12-11T19:30:00Z", 101.4, 108, 101.2, 107.8),
      minute("2026-12-11T20:00:00Z", 107.8, 111, 107.5, 110.5),
    ],
  };
  const NOW = new Date("2026-12-12T02:00:00Z");

  // The whole day's bar would call it a stop-out.
  assert.equal(
    gradeDay(p.id, { ...p, shares: 10 }, day("2026-12-11", 100, 111, 97, 110), CONFIG.costs).status,
    "stop",
  );

  // Without minute bars it waits, rather than grade on the whole day.
  const waiting = await review(ledger, CONFIG, fakeProvider(data), NOW, null);
  assert.equal(waiting.graded.length, 0);
  assert.match(waiting.skipped.join(";"), /waits for minute bars/);

  const result = await review(ledger, CONFIG, fakeProvider(data), NOW, minutes);
  assert.equal(result.graded.length, 1);
  assert.notEqual(result.graded[0]?.worst.status, "stop");
  assert.ok((result.graded[0]?.worst.r ?? 0) > 0);
  ledger.close();
});

test("a fractional crypto position splits exactly at target 1", () => {
  const plan = {
    side: "long" as const,
    entryLow: 100,
    entryHigh: 100,
    stop: 96,
    target1: 108,
    target2: 120,
    shares: 0.0625,
  };
  const g = gradeDay("x", plan, day("2026-12-11", 100, 109, 99, 104.5), {
    slippageBps: 0,
    commissionPerShare: 0,
  });
  assert.equal(g.status, "target1");
  // Half out at 108 (+8), half at the close 104.5 (+4.5): 0.03125 * 12.5.
  assert.ok(Math.abs(g.pnl - 0.39) < 0.01, `pnl ${g.pnl}`);
  assert.ok(g.pnl > 0);
});

test("a dropped connection is retried, then reported as missing data so the fallback takes over", async () => {
  let calls = 0;
  const down = async () => {
    calls++;
    throw new TypeError("fetch failed");
  };
  const a = alpacaDaily(KEYS, down as never, () => new Date("2026-12-14T15:00:00Z"), noWait);
  await assert.rejects(a.dailyBars("ZZZ"), DataError);
  assert.equal(calls, 5);
  const b = fakeProvider(new Map([["ZZZ", [day("2026-12-10", 1, 2, 1, 1.5)]]]));
  assert.equal((await withFallback(a, b).dailyBars("ZZZ")).length, 1);
});

test("one failed prefetch batch doesn't throw away the others", async () => {
  const symbols = Array.from({ length: 250 }, (_, i) =>
    `S${String.fromCharCode(65 + (i % 26))}${i}`.slice(0, 5),
  );
  const unique = [...new Set(symbols)];
  let perSymbol = 0;
  const get = async (url: string) => {
    const q = new URL(url).searchParams;
    const list = (q.get("symbols") ?? "").split(",");
    if (list.length === 1) perSymbol++;
    if (list.includes(unique[0] as string)) return json({ message: "down" }, 500);
    return json({
      bars: Object.fromEntries(
        list.map((s) => [s, [{ t: "2026-12-10T05:00:00Z", o: 1, h: 2, l: 1, c: 1.5, v: 9 }]]),
      ),
      next_page_token: null,
    });
  };
  const data = alpacaDaily(KEYS, get as never, () => new Date("2026-12-14T15:00:00Z"), noWait);
  await data.prefetch(unique, "2026-12-01");
  const last = unique.at(-1) as string;
  assert.equal((await data.dailyBars(last, "2026-12-01")).length, 1);
  assert.equal(perSymbol, 0, "the second batch was cached");
});
