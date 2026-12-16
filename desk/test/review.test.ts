import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { Ledger } from "../src/core/db.ts";
import type { Bar, Proposal } from "../src/core/types.ts";
import { AV_BUDGET, avAllowed, avBudgetNote, avCallsToday, budgeted } from "../src/data/avBudget.ts";
import { PAPER_EXTRA, paperCosts } from "../src/exec/paperCosts.ts";
import { buildTicket } from "../src/exec/ticket.ts";
import { freezeLine, freezeStatus, onTimeDays } from "../src/flow/freeze.ts";
import { noteTest, TEST_CAPS, testsLeft } from "../src/flow/rules.ts";
import { blendWeights, unsentReviews } from "../src/flow/scoring.ts";
import { harshCosts } from "../src/lab/lab.ts";
import { alertCaption, bracketLines, OWN_ACCOUNT_PCT_PER_TRADE } from "../src/notify/fancy.ts";
import {
  lastMonth,
  markMonthCardSent,
  monthCard,
  monthCardSent,
  monthCardText,
  spyMonthPct,
} from "../src/report/monthCard.ts";
import { realVsPaper, scorecardText } from "../src/report/scorecard.ts";
import { DEFAULT_WEIGHTS, FACTORS, SCORE } from "../src/report/tradeScore.ts";
import { CONFIG } from "./helpers.ts";

const P: Proposal = {
  id: "p1",
  runId: "r",
  recipeId: "rec",
  agent: "rico",
  atr: 2,
  lastClose: 100,
  avgVolume: 1e7,
  why: "test",
  symbol: "ABC",
  side: "long",
  basedOn: "2027-01-11",
  entryLow: 99,
  entryHigh: 100,
  stop: 95,
  target1: 110,
  target2: 120,
  score: 1,
};

// --- 1. Feature freeze ---

test("the freeze counts trading days with an on-time morning scan", () => {
  const run = (startedAt: string, kind = "scan", finished = true) => ({
    kind,
    startedAt,
    finishedAt: finished ? startedAt : null,
  });
  const runs = [
    run("2027-01-04T12:08:00Z"),
    run("2027-01-04T13:08:00Z"), // same day twice counts once
    run("2027-01-05T15:00:00Z"), // 10:00 New York: late
    run("2027-01-06T12:08:00Z", "intraday"),
    run("2027-01-07T12:08:00Z", "scan", false), // never finished
    run("2027-01-08T12:08:00Z"),
    run("2026-12-15T12:08:00Z"), // before the freeze
  ];
  assert.equal(onTimeDays(runs, "2026-12-17"), 2);
  const s = freezeStatus({ freeze: { since: "2026-12-17", onTimeDays: 20 } }, runs);
  assert.deepEqual(s, { on: true, since: "2026-12-17", onTimeDays: 2, needed: 20 });
  assert.match(freezeLine(s as NonNullable<typeof s>), /2 of 20 on-time trading days/);
  const done = freezeStatus({ freeze: { since: "2026-12-17", onTimeDays: 2 } }, runs);
  assert.equal(done?.on, false);
  assert.equal(freezeStatus({}, runs), null);
});

// --- 2. Workday bracket on the top pick ---

test("the top pick's card writes out the ticket's own orders: a stop-limit and one bracket per half", () => {
  const t = buildTicket(P, 40, CONFIG, "2027-01-11T13:00:00Z");
  assert.deepEqual(bracketLines(t), [
    "🕖 <b>Set before 7:30 AM MT</b> (2 brackets, Day):",
    "⚠️ 40 shares ($4,000) is the paper ticket's size, not yours: put at most 10% of your own account in one trade (10% of it divided by $100.00 a share, split between the brackets).",
    "1) BUY 20 STOP LIMIT stop $99.00 limit $100.00 · take profit SELL LIMIT $110.00 · stop loss SELL STOP $95.00",
    "2) BUY 20 STOP LIMIT stop $99.00 limit $100.00 · take profit SELL LIMIT $120.00 · stop loss SELL STOP $95.00",
    "Cancel it if it opens above $100.00.",
    "Flat by 1:45 PM MT: cancel what's left and close.",
  ]);
  // Every number on the card is the ticket's: quantities per half, the near/far entry, both targets.
  const [t1, t2] = t.targets;
  assert.equal((t1?.quantity ?? 0) + (t2?.quantity ?? 0), t.quantity);
  const short = buildTicket({ ...P, side: "short", stop: 105, target1: 90, target2: 85 }, 9, CONFIG, "x");
  const lines = bracketLines(short);
  assert.equal(lines.at(-2), "Cancel it if it opens below $99.00.");
  assert.equal(
    lines[2],
    "1) SELL SHORT 4 STOP LIMIT stop $100.00 limit $99.00 · take profit BUY LIMIT $90.00 · stop loss BUY STOP $105.00",
  );
  assert.equal(
    lines[3],
    "2) SELL SHORT 5 STOP LIMIT stop $100.00 limit $99.00 · take profit BUY LIMIT $85.00 · stop loss BUY STOP $105.00",
  );
  // A one-share ticket is one bracket, at target 2, as the bridge sends it.
  const one = bracketLines(buildTicket(P, 1, CONFIG, "x"));
  assert.equal(one[0], "🕖 <b>Set before 7:30 AM MT</b> (1 bracket, Day):");
  assert.match(one[2] ?? "", /^BUY 1 STOP LIMIT .* SELL LIMIT \$120\.00/);
  // No resting buy limit: it would fill on a gap down through the stop, which the paper grade calls no fill.
  assert.doesNotMatch(bracketLines(t).join("\n"), /BUY \d+ LIMIT/);
  // A plan a bracket can't play gets no bracket on the card.
  assert.match(
    bracketLines(buildTicket({ ...P, anchor: "open" }, 40, CONFIG, "x"))[0] ?? "",
    /No hand bracket/,
  );
  const caption = alertCaption({ p: P, score: 8, top: true, ticket: t });
  assert.match(caption, /Set before 7:30 AM MT/);
  assert.doesNotMatch(caption, /BUY 40 LIMIT/, "never a plain limit for the whole position");
  assert.ok(caption.length <= 1024);
  assert.doesNotMatch(alertCaption({ p: P, score: 8 }), /Set before/, "only the top pick");
});

test("the card says its shares are the paper ticket's, and gives the per-trade cap for your own account", () => {
  // A $100 top pick sized on the $50,000 paper account: 125 shares, $12,500. The owner's own $1,500
  // account may put $150 (10%) in one trade, as the IBKR bridge caps it.
  const big = buildTicket({ ...P, entryLow: 99, entryHigh: 100, stop: 98 }, 125, CONFIG, "x");
  const lines = bracketLines(big);
  assert.match(lines[1] ?? "", /125 shares \(\$12,500\) is the paper ticket's size, not yours/);
  assert.match(lines[1] ?? "", /at most 10% of your own account in one trade/);
  assert.equal(OWN_ACCOUNT_PCT_PER_TRADE, 10);
  const caption = alertCaption({ p: P, score: 8, top: true, ticket: big });
  assert.match(caption, /paper ticket's size, not yours/);
  assert.ok(caption.length <= 1024);
});

// --- 3. Realistic paper costs ---

test("paper trades pay the lab's harsh costs, more on a gap and a small float", () => {
  const base = { slippageBps: 5, commissionPerShare: 0, borrowPctPerYear: 3 };
  const harsh = harshCosts("large", base)(P, 1);
  const plain = paperCosts(base, P);
  assert.equal(plain.slippageBps, harsh.slippageBps);
  assert.ok(plain.slippageBps >= 15, "at least three times the base");
  assert.equal(plain.borrowPctPerYear, 3);
  const bar = (open: number, close: number): Bar => ({
    date: "d",
    open,
    high: open,
    low: open,
    close,
    volume: 1,
  });
  const gapped = paperCosts(base, P, { session: bar(104, 104), prev: bar(100, 100) });
  assert.equal(gapped.slippageBps, plain.slippageBps + PAPER_EXTRA.gapBps);
  const float = paperCosts(base, P, { floatShares: 30e6 });
  assert.equal(float.slippageBps, plain.slippageBps + PAPER_EXTRA.floatBps);
  const tiny = { ...P, avgVolume: 1e5 };
  assert.equal(
    paperCosts(base, tiny, { floatShares: 30e6 }).slippageBps,
    harshCosts("large", base)(tiny, 1).slippageBps,
    "no second small-company charge",
  );
});

// --- 4. Your real fills toward the money gate ---

test("the private scorecard counts your real trades beside the paper ones toward the gate", () => {
  const s = {
    rows: [
      { symbol: "ABC", side: "long" as const, date: "2027-01-12", paperR: 1, yourR: 0.5, entryGap: 0.1 },
      { symbol: "XYZ", side: "long" as const, date: "2027-01-13", paperR: -1, yourR: -1.5, entryGap: 0.2 },
    ],
    compared: 2,
    paperAvgR: 0,
    yourAvgR: -0.5,
    avgEntryGap: 0.15,
    paperAll: { trades: 10, avgR: 0.2 },
  };
  assert.match(
    scorecardText(s, 50),
    // Both alerts also filled on paper: each counts once, with your result in place of the paper one.
    /Toward the 50-trade money gate: 10 alerts \(8 paper \+ 2 of yours, each alert once\), \+0\.10R a trade together; yours alone -0\.50R/,
  );
  assert.doesNotMatch(scorecardText(realVsPaper([], [])), /Toward the/);
});

// --- 5. Fewer strategies tested ---

test("rule tests are capped per 30 days, yours and the swarm's apart", () => {
  const ledger = new Ledger(":memory:");
  const now = new Date("2027-01-31T03:00:00Z");
  for (let i = 0; i < TEST_CAPS.you; i++) noteTest(ledger, "you", now);
  assert.equal(testsLeft(ledger, "you", now), 0);
  assert.equal(testsLeft(ledger, "swarm", now), TEST_CAPS.swarm);
  assert.equal(testsLeft(ledger, "you", new Date("2027-03-05T03:00:00Z")), TEST_CAPS.you, "a month later");
  ledger.close();
});

// --- 6. Slower score updates ---

test("the score weights move a quarter of the way toward each refit and still sum to 1", () => {
  const next = Object.fromEntries(FACTORS.map((k, i) => [k, i === 0 ? 1 : 0])) as typeof DEFAULT_WEIGHTS;
  const blended = blendWeights(DEFAULT_WEIGHTS, next, SCORE.blend);
  const first = FACTORS[0] as (typeof FACTORS)[number];
  assert.ok(blended[first] > DEFAULT_WEIGHTS[first]);
  assert.ok(blended[first] < 0.5, "one refit can't swing it far");
  const sum = FACTORS.reduce((a, k) => a + blended[k], 0);
  assert.ok(Math.abs(sum - 1) < 0.05, String(sum));
  assert.equal(SCORE.minFit, 60);
});

// --- 7. Alpha Vantage's 25 calls a day ---

test("Alpha Vantage calls are counted, overviews stop at the reserve, the calendar gets the rest", async () => {
  const ledger = new Ledger(":memory:");
  const now = new Date("2027-01-12T13:00:00Z");
  let made = 0;
  const get = async () => {
    made++;
    return new Response("{}", { status: 200 });
  };
  const overview = budgeted(ledger, "overview", get, () => now);
  for (let i = 0; i < 30; i++) await overview("https://www.alphavantage.co/query?function=OVERVIEW");
  assert.equal(made, AV_BUDGET.perDay - AV_BUDGET.reserve);
  assert.equal((await overview("x")).status, 429);
  assert.equal(avAllowed(ledger, "earnings", now), true);
  const earnings = budgeted(ledger, "earnings", get, () => now);
  for (let i = 0; i < 10; i++) await earnings("x");
  assert.equal(avCallsToday(ledger, now), AV_BUDGET.perDay);
  assert.match(avBudgetNote(ledger, now) ?? "", /25 of 25 calls used/);
  assert.equal(avCallsToday(ledger, new Date("2027-01-13T13:00:00Z")), 0, "a new day");
  ledger.close();
});

// --- 8. Monthly report card ---

test("the report card splits code-only, AI-debated and top picks, against SPY", () => {
  const g = (id: string, r: number, date = "2027-01-12", fill: number | null = 100) => ({
    p: { id },
    worst: { r, fill, tradeDate: date },
  });
  const card = monthCard(
    "2027-01",
    [g("a", 1), g("b", -1), g("c", 2), g("d", 0, "2027-01-20", null), g("old", 5, "2026-12-30")],
    new Set(["c", "d"]),
    new Set(["c"]),
    [
      { date: "2026-12-31", open: 100, high: 100, low: 100, close: 100, volume: 1 },
      { date: "2027-01-29", open: 103, high: 103, low: 103, close: 103, volume: 1 },
    ],
  );
  assert.deepEqual(card.rows[0], { label: "Code only", trades: 2, winRate: 50, avgR: 0, totalR: 0 });
  assert.deepEqual(card.rows[1], { label: "AI-debated", trades: 1, winRate: 100, avgR: 2, totalR: 2 });
  assert.equal(card.rows[2]?.trades, 1);
  assert.equal(card.spyPct, 3);
  assert.match(monthCardText(card), /Report card, 2027-01[\s\S]*SPY: \+3% for the month/);
  assert.equal(lastMonth("2027-01-05"), "2026-12");
  assert.equal(lastMonth("2027-03-01"), "2027-02");
  assert.equal(spyMonthPct([], "2027-01"), null);
});

test("the month's card is marked sent only after the evening message carrying it went", () => {
  const ledger = new Ledger(":memory:");
  assert.equal(monthCardSent(ledger, "2027-01"), false);
  markMonthCardSent(ledger, "2027-01");
  assert.equal(monthCardSent(ledger, "2027-01"), true);
  assert.equal(monthCardSent(ledger, "2027-02"), false);
  const cli = readFileSync(new URL("../src/cli.ts", import.meta.url), "utf8");
  const report = cli.slice(cli.indexOf("function monthReport("));
  assert.doesNotMatch(report.slice(0, report.indexOf("\n}\n")), /setState\(key, "sent"\)|markMonthCardSent/);
  assert.match(
    cli,
    /if \(sent\) \{[^}]*markReviewSent[\s\S]{0,200}markMonthCardSent\(ledger, report\.month\)/,
  );
});

test("reviews an evening message failed to deliver are offered again for a week", () => {
  const ledger = new Ledger(":memory:");
  ledger.saveReview("a", "missed", { proposalId: "a", title: "A" });
  ledger.saveReview("b", "missed", { proposalId: "b", title: "B" });
  ledger.markReviewSent("b");
  const now = new Date(Date.now() + 60_000);
  assert.deepEqual(
    unsentReviews(ledger, now).map((r) => r.proposalId),
    ["a"],
  );
  assert.deepEqual(unsentReviews(ledger, now, new Set(["a"])), [], "this run's new ones aren't doubled");
  assert.deepEqual(unsentReviews(ledger, new Date(Date.now() + 8 * 86_400_000)), [], "a week old: dropped");
  const cli = readFileSync(new URL("../src/cli.ts", import.meta.url), "utf8");
  assert.match(cli, /const reviews = \[\.\.\.unsentReviews\(ledger/);
});
