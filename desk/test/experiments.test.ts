import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { Ledger } from "../src/core/db.ts";
import type { Bar, Side } from "../src/core/types.ts";
import { shiftDays } from "../src/lab/backtest.ts";
import {
  EXPERIMENTS,
  type Experiment,
  experimentTags,
  FORWARD,
  forwardResults,
  forwardRound,
  tagIdea,
  tagNewIdeas,
} from "../src/lab/experiments.ts";
import { learningLog } from "../src/report/learningLog.ts";

/** `n` daily bars ending on `end`, closing at close(i) with volume vol(i). */
function series(n: number, end: string, close: (i: number) => number, vol = (_: number) => 1e6): Bar[] {
  return Array.from({ length: n }, (_, i) => {
    const c = close(i);
    return { date: shiftDays(end, i - n + 1), open: c, high: c, low: c, close: c, volume: vol(i) };
  });
}

let k = 0;
function idea(ledger: Ledger, symbol: string, side: Side, basedOn: string, tradeDate: string, r: number) {
  const id = `${basedOn}:${symbol}:${k++}`;
  ledger.addProposal(
    {
      id,
      runId: "r",
      recipeId: "rico-breakout@x",
      agent: "rico",
      symbol,
      side,
      basedOn,
      entryLow: 10,
      entryHigh: 10.2,
      stop: 9.5,
      target1: 11.5,
      target2: 12,
      atr: 1,
      lastClose: 10,
      avgVolume: 1e7,
      score: 1,
      why: "w",
    },
    10,
    "shadow",
  );
  ledger.saveOutcome({
    proposalId: id,
    order: "worst",
    tradeDate,
    status: "close",
    fill: 10,
    exit: 10,
    r,
    pnl: 0,
  });
  return id;
}

test("each filter reads only bars up to the signal day, and says so when they can't tell", () => {
  const day = "2027-03-01";
  // A stock rising steadily, above its 200-day average, beating a flat SPY, with a volume spike that day.
  const up = series(
    260,
    day,
    (i) => 50 + i * 0.2,
    (i) => (i === 259 ? 3e6 : 1e6),
  );
  const flat = series(260, day, () => 400);
  const long = tagIdea({ side: "long", basedOn: day }, up, flat);
  assert.deepEqual(long, { "trend-200d": 1, "rs-spy-63d": 1, "spy-50d": 0, "volume-1p5x": 1 });
  const short = tagIdea({ side: "short", basedOn: day }, up, flat);
  assert.equal(short["trend-200d"], 0, "a short wants the stock under its average");
  assert.equal(short["rs-spy-63d"], 0);
  // A later bar never counts: the spike after the signal day is ignored.
  const quiet: Bar = { ...(up[259] as Bar), volume: 1e6 };
  const later = [...up.slice(0, 259), quiet, ...series(5, shiftDays(day, 5), () => 99)];
  assert.equal(tagIdea({ side: "long", basedOn: day }, later, flat)["volume-1p5x"], 0);
  // Too few bars for a 200-day average, or no bar on the signal day: can't tell.
  const short60 = series(60, day, (i) => 50 + i);
  assert.equal(tagIdea({ side: "long", basedOn: day }, short60, flat)["trend-200d"], null);
  const missed = tagIdea({ side: "long", basedOn: shiftDays(day, 1) }, up, flat);
  assert.deepEqual(Object.values(missed), [null, null, null, null]);
  // An idea from before the test started counts for nothing.
  assert.deepEqual(tagIdea({ side: "long", basedOn: "2026-12-01" }, up, flat), {});
});

test("ideas are tagged once, stocks only, and a stock whose bars fail waits for the next run", async () => {
  const ledger = new Ledger(":memory:");
  const day = "2027-01-04";
  const a = idea(ledger, "AAA", "long", day, "2027-01-05", 1);
  const b = idea(ledger, "BBB", "long", day, "2027-01-05", -1);
  idea(ledger, "BTC/USD", "long", day, "2027-01-05", 1);
  idea(ledger, "OLD", "long", "2026-12-01", "2026-12-02", 1);
  const spy = series(260, day, () => 400);
  let calls = 0;
  const first = await tagNewIdeas({
    ledger,
    spy,
    bars: async (s) => {
      calls++;
      if (s === "BBB") throw new Error("down");
      return series(260, day, (i) => 50 + i * 0.2);
    },
  });
  assert.equal(first.tagged, 1);
  assert.equal(first.left, 1);
  assert.ok(experimentTags(ledger)[a]);
  assert.equal(experimentTags(ledger)[b], undefined);
  assert.equal(calls, 2, "crypto and ideas from before the start are never fetched");
  const again = await tagNewIdeas({ ledger, spy, bars: async () => series(260, day, () => 10) });
  assert.equal(again.tagged, 1, "only the one left over");
});

/** A filter that keeps every idea on an odd day of the month: a clean split to test the statistics. */
const ODD: Experiment = {
  id: "odd-day",
  title: "odd days",
  source: "test",
  since: "2026-12-16",
  keeps: ({ bars }) => Number((bars.at(-1) as Bar).date.slice(8)) % 2 === 1,
};

const letter = (n: number) => "ABCDEFGHIJKLMNOPQRSTUVWXYZ"[n] as string;
/** A made-up stock symbol for month m, day d. */
const symbolFor = (m: number, d: number) => `S${letter(m)}${letter(d)}`;

function record(ledger: Ledger, months: number, gap: (m: number) => number): void {
  for (let m = 0; m < months; m++)
    for (let d = 1; d <= 20; d++) {
      const basedOn = `2027-${String(m + 1).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
      const kept = d % 2 === 1;
      // A little spread inside each month, so the monthly gaps aren't all identical.
      const r = (kept ? gap(m) : 0) + ((d % 4) - 1.5) * 0.2;
      idea(ledger, symbolFor(m, d), "long", basedOn, basedOn, r);
    }
}

function tagAll(ledger: Ledger) {
  const tags: Record<string, Record<string, 1 | 0 | null>> = {};
  for (const g of ledger.graded()) {
    const bar: Bar = { date: g.proposal.basedOn, open: 1, high: 1, low: 1, close: 1, volume: 1 };
    tags[g.proposal.id] = tagIdea(g.proposal, [bar], [], [ODD]);
  }
  return tags;
}

test("a filter needs enough ideas a side over enough months before any verdict", () => {
  const ledger = new Ledger(":memory:");
  record(ledger, 2, () => 1);
  const [r] = forwardResults(ledger.graded(), tagAll(ledger), [ODD]);
  assert.equal(r?.verdict, "too few");
  assert.equal(r?.months, 2);
});

test("a steady gap over many months is a finding; a gap from one lucky month is not", () => {
  const steady = new Ledger(":memory:");
  record(steady, 8, (m) => 0.5 + (m % 3) * 0.1);
  const [helps] = forwardResults(steady.graded(), tagAll(steady), [ODD]);
  assert.equal(helps?.verdict, "keeping helps");
  assert.ok((helps?.kept.n ?? 0) >= FORWARD.minEach && (helps?.dropped.n ?? 0) >= FORWARD.minEach);
  assert.equal(helps?.halvesAgree, true);
  const lucky = new Ledger(":memory:");
  record(lucky, 8, (m) => (m === 0 ? 4 : -0.05 * (m % 2)));
  const [noise] = forwardResults(lucky.graded(), tagAll(lucky), [ODD]);
  assert.equal(noise?.verdict, "no clear difference");
});

test("the weekly round logs a verdict only when it changes, and never throws", async () => {
  const ledger = new Ledger(":memory:");
  const lines = await forwardRound({ ledger, spy: null, bars: async () => null, today: "2027-01-09" });
  assert.match(lines[0] ?? "", /^FORWARD TESTS .*none is switched on/);
  assert.equal(lines.length, EXPERIMENTS.length + 2, "one line a filter, and the no-SPY note");
  assert.equal(learningLog(ledger).length, 0, "too few is where every filter starts: nothing to log");
  const broken = await forwardRound({
    ledger: {
      graded: () => {
        throw new Error("boom");
      },
    } as unknown as Ledger,
    spy: [],
    bars: async () => null,
    today: "2027-01-09",
  });
  assert.match(broken[0] ?? "", /could not run \(boom\)/);
});

test("nothing in the trade paths reads the forward tests", () => {
  const src = new URL("../src/", import.meta.url).pathname;
  for (const dir of ["risk", "exec", "notify", "flow", "engine", "agents", "data", "core"]) {
    for (const f of readdirSync(join(src, dir))) {
      const text = readFileSync(join(src, dir, f), "utf8");
      assert.doesNotMatch(text, /experiments\.ts|experiments:/, `${dir}/${f}`);
    }
  }
});
