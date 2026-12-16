import assert from "node:assert/strict";
import { test } from "node:test";
import { INTRADAY_SUFFIX } from "../src/core/buckets.ts";
import { Ledger } from "../src/core/db.ts";
import type { Alert, Proposal } from "../src/core/types.ts";
import { digestText } from "../src/flow/digest.ts";
import {
  pickTop,
  saveTopPick,
  topPickLines,
  topPickOn,
  topPicks,
  topRecord,
  topRecordLine,
} from "../src/flow/topPick.ts";
import { cardSvg } from "../src/notify/card.ts";
import { alertCaption } from "../src/notify/fancy.ts";
import { appFeed } from "../src/report/app.ts";
import { CONFIG } from "./helpers.ts";

const BASED = "2024-04-26";

function idea(symbol: string, recipeId: string, score: number, over: Partial<Proposal> = {}): Proposal {
  return {
    id: `${BASED}:${symbol}:${recipeId}`,
    runId: "r1",
    recipeId,
    agent: "rico",
    symbol,
    side: "long",
    basedOn: BASED,
    entryLow: 99,
    entryHigh: 100,
    stop: 98,
    target1: 103,
    target2: 105,
    atr: 2,
    lastClose: 100,
    avgVolume: 1e6,
    score,
    why: "a test setup",
    ...over,
  };
}

const alertOf = (p: Proposal): Alert => ({
  id: `a:${p.id}`,
  proposalId: p.id,
  shares: 10,
  riskDollars: 20,
  outBy: "13:45",
  text: `${p.symbol} BUY (paper)\nbody`,
  createdAt: "2024-04-29T12:00:00.000Z",
});

function ledgerWith(ps: Proposal[]): Ledger {
  const ledger = new Ledger(":memory:");
  for (const p of ps) {
    ledger.addProposal(p, 10, "alerted");
    ledger.addAlert(alertOf(p));
  }
  return ledger;
}

test("the top pick is the highest trade score among same-day stock ideas", () => {
  const a = idea("AAA", "orb@1", 5);
  const b = idea("BBB", `orb@1${INTRADAY_SUFFIX}`, 6);
  const moon = idea("MOON", "moonshot@1", 9);
  const ledger = ledgerWith([a, b, moon]);
  const scores: Record<string, number> = { AAA: 7.2, BBB: 6.1, MOON: 9.9 };
  const pick = pickTop(
    [a, b, moon].map(alertOf),
    (id) => ledger.proposal(id),
    (p) => scores[p.symbol] ?? 0,
  );
  // MOON scores higher, but a moonshot is never the top pick.
  assert.equal(pick?.proposalId, a.id);
});

test("ties go to the stronger setup, then the better reward to risk", () => {
  const a = idea("AAA", "orb@1", 5);
  const b = idea("BBB", "orb@1", 6);
  const c = idea("CCC", "orb@1", 6, { target1: 106 });
  const ledger = ledgerWith([a, b, c]);
  const pick = pickTop(
    [a, b, c].map(alertOf),
    (id) => ledger.proposal(id),
    () => 7,
  );
  assert.equal(pick?.proposalId, c.id);
});

test("no eligible ideas means no top pick", () => {
  const moon = idea("MOON", "moonshot@1", 9);
  const ledger = ledgerWith([moon]);
  assert.equal(
    pickTop(
      [alertOf(moon)],
      (id) => ledger.proposal(id),
      () => 9,
    ),
    null,
  );
  assert.equal(
    pickTop(
      [],
      () => null,
      () => 0,
    ),
    null,
  );
});

test("one top pick per day is kept, and its record says unproven until graded", () => {
  const a = idea("AAA", "orb@1", 5);
  const b = idea("BBB", "orb@1", 6);
  const ledger = ledgerWith([a, b]);
  saveTopPick(ledger, "2024-04-29", a.id);
  saveTopPick(ledger, "2024-04-29", b.id);
  assert.equal(topPickOn(ledger, "2024-04-29"), a.id);
  assert.deepEqual(Object.keys(topPicks(ledger)), ["2024-04-29"]);
  const empty = topRecord(ledger);
  assert.equal(empty.filled, 0);
  assert.match(topRecordLine(empty), /^Unproven: no top pick/);
  for (const order of ["worst", "best"] as const)
    ledger.saveOutcome({
      proposalId: a.id,
      order,
      tradeDate: "2024-04-29",
      status: "target1",
      fill: 100,
      exit: 103,
      r: 1.5,
      pnl: 30,
    });
  const rec = topRecord(ledger);
  assert.deepEqual([rec.graded, rec.filled, rec.wins, rec.avgR], [1, 1, 1, 1.5]);
  assert.match(topRecordLine(rec), /^Unproven: 1 graded top pick, 1 won, average \+1\.50R \(needs 20/);
});

test("the morning list leads with the top pick and stars its row", () => {
  const a = idea("AAA", "orb@1", 5);
  const b = idea("BBB", "orb@1", 6);
  const ledger = ledgerWith([a, b]);
  const lines = topPickLines(b, 7.4, "11:45 AM MT", topRecord(ledger));
  const text = digestText(ledger, CONFIG, [alertOf(b), alertOf(a)], new Date("2024-04-29T12:40:00Z"), {
    alertId: alertOf(b).id,
    lines,
  });
  const rows = text.split("\n");
  assert.match(rows[1] ?? "", /^⭐ TOP PICK TODAY: BUY BBB$/);
  assert.ok(rows.some((r) => /target \$103\.00 \(then \$105\.00\) · stop \$98\.00/.test(r)));
  assert.ok(
    rows.some((r) =>
      /out by 11:45 AM MT\. Highest trade score this morning: 7\.4\/10 before the desk's vote \(its alert has the final score\)/.test(
        r,
      ),
    ),
  );
  assert.ok(rows.some((r) => r.startsWith("Unproven")));
  assert.ok(rows.some((r) => /^1\. ⭐ BUY BBB/.test(r)));
  assert.ok(rows.some((r) => /^2\. BUY AAA/.test(r)));
  // Without a top pick the list reads as before.
  assert.ok(!digestText(ledger, CONFIG, [alertOf(a)], new Date("2024-04-29T12:40:00Z")).includes("⭐"));
});

test("the card and caption carry the top-pick badge only for the top pick", () => {
  const base = {
    symbol: "AAA",
    side: "long" as const,
    agent: "Rico",
    bars: [],
    entryLow: 99,
    entryHigh: 100,
    stop: 98,
    target1: 103,
    target2: 105,
    hold: "Day trade",
    valid: "Valid today",
  };
  assert.match(cardSvg({ ...base, topPick: true }), /TOP PICK/);
  assert.doesNotMatch(cardSvg(base), /TOP PICK/);
  const p = idea("AAA", "orb@1", 5);
  assert.match(alertCaption({ p, score: 7, top: true }), /^⭐ <b>TOP PICK OF THE DAY<\/b>/);
  assert.doesNotMatch(alertCaption({ p, score: 7 }), /TOP PICK/);
});

test("the app marks the top pick and shows it first", () => {
  const a = idea("AAA", "orb@1", 9);
  const b = idea("BBB", "orb@1", 2);
  const ledger = ledgerWith([a, b]);
  const feed = appFeed({
    ideas: ledger.proposals(),
    graded: [],
    tickets: [],
    config: CONFIG,
    spy: null,
    ivan: [],
    market: null,
    bars: new Map(),
    topPicks: { "2024-04-29": b.id },
    now: new Date("2024-04-29T13:00:00Z"),
  });
  assert.deepEqual(
    feed.today.map((i) => [i.symbol, i.top]),
    [
      ["BBB", true],
      ["AAA", false],
    ],
  );
});
