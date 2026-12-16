import assert from "node:assert/strict";
import { test } from "node:test";
import type { Tier } from "../src/lab/scoreboard.ts";
import { SIZE, type SizeInput, wouldSize } from "../src/lab/scoreboardSize.ts";
import { seeded } from "../src/lab/stats.ts";

const LOSING: SizeInput["forward"] = {
  n: 40,
  avgR: -0.4,
  floor: -0.6,
  t: -4,
  months: 6,
  maxDDR: 18,
  older: { n: 20, avgR: -0.3 },
  newer: { n: 20, avgR: -0.5 },
};
const WINNING: SizeInput["forward"] = {
  n: 70,
  avgR: 0.3,
  floor: 0.1,
  t: 4,
  months: 8,
  maxDDR: 5,
  older: { n: 35, avgR: 0.3 },
  newer: { n: 35, avgR: 0.3 },
};
const input = (patch: Partial<SizeInput>): SizeInput => ({
  tier: "unproven",
  freshTier: patch.tier ?? "unproven",
  loserSince: null,
  today: "2027-01-10",
  forward: WINNING,
  dsr: 0.97,
  replay: { trades: 50, avgR: 0.2 },
  halted: false,
  ...patch,
});

test("by default every strategy stays at base size", () => {
  for (const tier of ["unproven", "promising"] as Tier[]) {
    const s = wouldSize(input({ tier }));
    assert.equal(s.multiplier, 1);
    assert.equal(s.trimmed, false);
  }
  assert.match(wouldSize(input({ tier: null })).reason, /unscored/);
  assert.equal(wouldSize(input({ forward: { ...WINNING, n: 0 } })).multiplier, 1);
});

test("a clear loser is trimmed to half on the day the rule is met, and off 28 days after that day", () => {
  const first = wouldSize(
    input({ tier: "reject", forward: LOSING, loserSince: "2027-01-01", today: "2027-01-10" }),
  );
  assert.equal(first.multiplier, 0.5);
  assert.equal(first.trimmed, true);
  assert.match(first.reason, /half size/);
  const second = wouldSize(
    input({ tier: "reject", forward: LOSING, loserSince: "2027-01-01", today: "2027-01-29" }),
  );
  assert.equal(second.multiplier, 0);
  assert.match(second.reason, /switch off/);
  const justBefore = wouldSize(
    input({ tier: "reject", forward: LOSING, loserSince: "2027-01-01", today: "2027-01-28" }),
  );
  assert.equal(justBefore.multiplier, 0.5, "27 days is not yet a second review");
});

test("a reject that is old but only just met the loser rule is half size, not off (the late-reject case)", () => {
  // The tier has been reject since January, but the evidence rule is first met on 2027-03-06: half size.
  const lateFirst = wouldSize({
    tier: "reject",
    freshTier: "reject",
    loserSince: null,
    today: "2027-03-06",
    forward: {
      ...LOSING,
      n: 35,
      months: 5,
      t: -3.5,
      older: { n: 17, avgR: -0.3 },
      newer: { n: 18, avgR: -0.5 },
    },
    dsr: 0.1,
    replay: null,
    halted: false,
  });
  assert.equal(lateFirst.multiplier, 0.5);
  assert.match(lateFirst.reason, /half size/);
  // Four weeks after the day the rule was first met it goes off.
  const later = wouldSize({
    ...input({ tier: "reject", forward: LOSING }),
    loserSince: "2027-03-06",
    today: "2027-04-03",
  });
  assert.equal(later.multiplier, 0);
});

test("the evidence rule: sample, one-sided t and both halves must all hold or nothing is trimmed", () => {
  const trim = (patch: Partial<SizeInput["forward"]>) =>
    wouldSize(input({ tier: "reject", forward: { ...LOSING, ...patch } }));
  assert.equal(trim({}).multiplier, 0.5);
  assert.equal(trim({ n: 29 }).multiplier, 1, "under 30 trades");
  assert.equal(trim({ months: 2 }).multiplier, 1, "under 3 months");
  assert.equal(trim({ t: -1 }).multiplier, 1, "not clearly below zero");
  assert.equal(trim({ t: null }).multiplier, 1);
  assert.equal(trim({ newer: { n: 20, avgR: 0.05 } }).multiplier, 1, "the newer, out-of-sample half is fine");
  assert.equal(trim({ older: { n: 20, avgR: 0.05 } }).multiplier, 1, "the older half is fine");
  assert.match(trim({ n: 29 }).reason, /only 29 graded trades/);
  // A reject by score alone, without the evidence rule, is no reason to trim.
  assert.equal(wouldSize(input({ tier: "unproven", forward: LOSING })).multiplier, 1);
});

test("an up-step needs the tier in force AND this week's tier to be champion-candidate", () => {
  assert.equal(wouldSize(input({ tier: "champion-candidate" })).multiplier, 1.25);
  const stale = wouldSize(input({ tier: "champion-candidate", freshTier: "promising" }));
  assert.equal(stale.multiplier, 1);
  assert.match(stale.reason, /no longer says so/);
  assert.equal(wouldSize(input({ tier: "champion-candidate", freshTier: null })).multiplier, 1);
  assert.equal(wouldSize(input({ tier: "promising", freshTier: "champion-candidate" })).multiplier, 1);
});

test("the drawdown halt forces base size: no trims and no step up", () => {
  assert.equal(wouldSize(input({ tier: "reject", forward: LOSING, halted: true })).multiplier, 1);
  assert.equal(wouldSize(input({ tier: "champion-candidate", halted: true })).multiplier, 1);
});

test("above base only for a champion-candidate whose forward record clears every gate", () => {
  const champ = (patch: Partial<SizeInput> = {}) =>
    wouldSize(input({ tier: "champion-candidate", ...patch }));
  assert.equal(champ().multiplier, 1.25);
  assert.equal(champ({ forward: { ...WINNING, n: 59 } }).multiplier, 1, "60 forward trades for 1.25");
  assert.equal(
    champ({ forward: { ...WINNING, floor: -0.01 } }).multiplier,
    1,
    "the floor must be above zero",
  );
  assert.equal(champ({ forward: { ...WINNING, maxDDR: 12 } }).multiplier, 1, "drawdown under 12R");
  assert.equal(champ({ forward: { ...WINNING, months: 5 } }).multiplier, 1, "six months of record");
  assert.equal(champ({ dsr: 0.9 }).multiplier, 1, "deflated Sharpe 0.95");
  assert.equal(champ({ replay: null }).multiplier, 1, "the replay has to agree");
  assert.equal(champ({ replay: { trades: 50, avgR: -0.1 } }).multiplier, 1);
  assert.equal(
    wouldSize(input({ tier: "promising" })).multiplier,
    1,
    "a winning record alone never raises a size",
  );
});

test("property: the multiplier is on a step, never above 1 unless a champion-candidate, never cut without the rule", () => {
  const rand = seeded(5);
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)] as T;
  const maybe = <T>(x: T): T | null => (rand() < 0.2 ? null : x);
  let cut = 0;
  let raised = 0;
  for (let k = 0; k < 2000; k++) {
    // A third of the draws are shaped like a loser, a third like a winner, a third are anything.
    const shape = pick(["loser", "winner", "any"] as const);
    const avg =
      shape === "loser" ? -0.1 - rand() * 0.5 : shape === "winner" ? 0.1 + rand() * 0.5 : rand() * 1.4 - 0.7;
    const i: SizeInput = {
      tier:
        shape === "loser"
          ? "reject"
          : shape === "winner"
            ? "champion-candidate"
            : maybe(pick(["champion-candidate", "promising", "unproven", "reject"] as Tier[])),
      freshTier: pick(["champion-candidate", "promising", "unproven", "reject", null] as (Tier | null)[]),
      loserSince: pick(["2027-01-01", "2026-11-01", null]),
      today: "2027-02-01",
      forward: {
        n: shape === "any" ? Math.floor(rand() * 120) : 60 + Math.floor(rand() * 60),
        avgR: shape === "any" ? maybe(avg) : avg,
        floor: shape === "any" ? maybe(avg - rand() * 0.3) : avg - rand() * 0.05,
        t: shape === "any" ? maybe(rand() * 10 - 5) : (avg > 0 ? 1 : -1) * (3 + rand() * 3),
        months: shape === "any" ? Math.floor(rand() * 12) : 6 + Math.floor(rand() * 6),
        maxDDR: shape === "any" ? rand() * 30 : rand() * 10,
        older: { n: 10, avgR: shape === "any" ? maybe(rand() - 0.5) : avg },
        newer: { n: 10, avgR: shape === "any" ? maybe(rand() - 0.5) : avg },
      },
      dsr: shape === "any" ? maybe(rand()) : 0.96,
      replay: shape === "any" ? maybe({ trades: 40, avgR: maybe(rand() - 0.5) }) : { trades: 40, avgR: 0.1 },
      halted: rand() < 0.1,
    };
    const s = wouldSize(i);
    assert.ok((SIZE.steps as readonly number[]).includes(s.multiplier), `${s.multiplier} is not a step`);
    assert.ok(s.multiplier <= 1.25);
    if (s.multiplier > 1) {
      raised++;
      assert.equal(i.tier, "champion-candidate");
      assert.equal(i.freshTier, "champion-candidate");
      assert.ok(!i.halted && i.forward.n >= SIZE.up.minTradesStep2 && (i.forward.floor ?? 0) > 0);
    }
    if (s.multiplier < 1) {
      cut++;
      assert.equal(i.tier, "reject");
      assert.ok(!i.halted && i.forward.n >= SIZE.trim.minTrades && (i.forward.older.avgR ?? 0) < 0);
      assert.ok(s.trimmed);
    }
    if (i.tier !== "champion-candidate") assert.ok(s.multiplier <= 1);
  }
  assert.ok(cut > 0 && raised > 0, "the generator reaches both directions");
});
