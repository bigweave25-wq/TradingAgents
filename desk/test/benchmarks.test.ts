import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import type { GradedRow } from "../src/core/db.ts";
import type { Bar } from "../src/core/types.ts";
import {
  type Benchmark,
  baselineFailure,
  baselines,
  benchSummary,
  benchText,
  betaSplit,
  drawPeer,
  ideaPct,
  trendRulePct,
  windowPct,
} from "../src/lab/benchmarks.ts";

const day = (i: number) => new Date(Date.UTC(2026, 0, 1) + i * 86_400_000).toISOString().slice(0, 10);
const bars = (closes: number[]): Bar[] =>
  closes.map((c, i) => ({ date: day(i), open: c, high: c + 1, low: c - 1, close: c, volume: 1e6 }));

test("the peer draw is fixed for an idea and comes from the pool", () => {
  const pool = ["AAA", "BBB", "CCC", "DDD"];
  const a = drawPeer("p-1", pool);
  assert.equal(drawPeer("p-1", pool), a);
  assert.ok(pool.includes(a as string));
  assert.equal(drawPeer("p-1", []), null);
});

test("window returns run open to close and flip for shorts", () => {
  const b = bars([100, 110, 120]);
  assert.equal(windowPct(b, day(0), day(2), "long"), 20);
  assert.equal(windowPct(b, day(0), day(2), "short"), -20);
  assert.equal(windowPct(b, day(5), day(6), "long"), null);
});

test("the trend rule sits out when the close disagrees with the 50-day average", () => {
  const up = bars(Array.from({ length: 60 }, (_, i) => 100 + i));
  assert.equal(trendRulePct(up, day(55), day(56), day(58), "short"), 0);
  assert.equal(trendRulePct(up, day(55), day(56), day(58), "long"), windowPct(up, day(56), day(58), "long"));
  assert.equal(trendRulePct(up.slice(0, 20), day(15), day(16), day(18), "long"), null);
});

test("the idea's own result comes from its fill and exit", () => {
  const g = { proposal: { side: "short" }, worst: { fill: 50, exit: 45 } } as unknown as GradedRow;
  assert.equal(ideaPct(g), 10);
  assert.equal(ideaPct({ ...g, worst: { ...g.worst, fill: null } } as GradedRow), null);
});

const row = (agent: string, ideaPct: number, spyPct: number, peer = 0): Benchmark => ({
  proposalId: `${agent}-${ideaPct}-${spyPct}`,
  agent,
  side: "long",
  from: day(1),
  to: day(2),
  ideaPct,
  peer: { symbol: "PEER", pct: peer },
  spyPct,
  trendPct: 0,
});

test("the beta split finds an agent that only rides the market", () => {
  const rider = Array.from({ length: 12 }, (_, i) => row("Rider", 2 * (i - 6), i - 6));
  const [b] = betaSplit(rider);
  assert.equal(b?.beta, 2);
  assert.equal(b?.alphaPct, 0);
  const few = betaSplit([row("New", 1, 1)]);
  assert.equal(few[0]?.beta, null);
});

test("the summary counts how often the desk beat its random peer", () => {
  const s = benchSummary([row("A", 2, 1, 1), row("A", -1, 0, 0), row("A", 3, 1, 4), row("A", 1, 1, 0)]);
  assert.equal(s.beatPeer, 0.5);
  assert.equal(s.ideaPct, 1.25);
  assert.match(benchText([row("A", 2, 1, 1)]), /random stock from the same sector/);
  assert.match(benchText([]), /no graded alerts/);
});

test("a strategy that only rides a steady rise doesn't beat being in every day", () => {
  const up = bars(Array.from({ length: 200 }, (_, i) => 100 * 1.002 ** i));
  const trade = (i: number) => ({
    proposal: { symbol: "UP", side: "long" as const },
    worst: { fill: (up[i] as Bar).open, exit: (up[i] as Bar).close },
  });
  const b = baselines({
    trades: [120, 140, 160].map(trade),
    series: new Map([["UP", up]]),
    hold: 1,
    from: day(0),
    testFrom: day(100),
    to: day(199),
  });
  assert.equal(b.strategyPct, b.alwaysPct);
  assert.match(baselineFailure(b) ?? "", /being in every day/);
  assert.equal(baselineFailure({ strategyPct: 1, alwaysPct: 0.1, regressionPct: 0.2 }), null);
  assert.match(
    baselineFailure({ strategyPct: 1, alwaysPct: 0.1, regressionPct: 2 }) ?? "",
    /one-line forecast/,
  );
});

test("SPY and the trend rule are saved at once; the peer waits for a complete sector list", async () => {
  const { Ledger } = await import("../src/core/db.ts");
  const { benchmarkGraded, benchmarks } = await import("../src/lab/benchmarks.ts");
  const ledger = new Ledger(":memory:");
  const graded = Array.from({ length: 3 }, (_, i) => ({
    proposal: { id: `p${i}`, agent: "Rico", symbol: `S${i}`, side: "long", basedOn: day(59) },
    alerted: true,
    worst: { fill: 100, exit: 101, tradeDate: day(61) },
  })) as unknown as GradedRow[];
  ledger.graded = () => graded;
  const b = bars(Array.from({ length: 70 }, (_, i) => 100 + i));
  const run = (pool: (s: string) => string[] | null, limit?: number) =>
    benchmarkGraded({
      ledger,
      spy: b,
      barsFor: async () => b,
      pool: async (s) => pool(s),
      ...(limit ? { limit } : {}),
    });
  // The sector list is incomplete: every idea still gets its SPY and trend parts now.
  const first = await run(() => null);
  assert.equal(first.length, 3);
  assert.ok(first.every((x) => x.spyPct !== null && x.peer === null && x.peerPending === true));
  assert.equal(benchmarks(ledger).length, 3);
  // A later run fills the peers in, and nothing is done twice.
  const second = await run(() => ["BBB"]);
  assert.equal(second.length, 3);
  assert.ok(second.every((x) => x.peer?.symbol === "BBB" && x.peerPending === undefined));
  assert.equal((await run(() => ["BBB"])).length, 0);
  ledger.close();
});

test("one idea stuck waiting for a peer never holds up the new ones behind it", async () => {
  const { Ledger } = await import("../src/core/db.ts");
  const { benchmarkGraded } = await import("../src/lab/benchmarks.ts");
  const ledger = new Ledger(":memory:");
  const graded = Array.from({ length: 4 }, (_, i) => ({
    proposal: { id: `q${i}`, agent: "Rico", symbol: `T${i}`, side: "long", basedOn: day(59) },
    alerted: true,
    worst: { fill: 100, exit: 101, tradeDate: day(61) },
  })) as unknown as GradedRow[];
  ledger.graded = () => graded;
  const b = bars(Array.from({ length: 70 }, (_, i) => 100 + i));
  const run = () =>
    benchmarkGraded({ ledger, spy: b, barsFor: async () => b, pool: async () => null, limit: 2 });
  assert.deepEqual(
    (await run()).map((x) => x.proposalId),
    ["q0", "q1"],
  );
  // The next run starts on the new ideas, not the two still owed a peer.
  assert.deepEqual(
    (await run()).map((x) => x.proposalId),
    ["q2", "q3"],
  );
  ledger.close();
});

test("the yardstick run resets its owed flag for each idea, so one SEC error blanks only that idea", () => {
  const cli = readFileSync(new URL("../src/cli.ts", import.meta.url), "utf8");
  assert.match(cli, /const pool = async \(symbol: string\)[\s\S]{0,200}?owed = false;/);
});
