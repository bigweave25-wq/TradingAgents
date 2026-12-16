import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { Ledger } from "../src/core/db.ts";
import type { OutcomeStatus } from "../src/core/types.ts";
import { activitySection, buildDashboard, ideaStatus, scoreSeries } from "../src/report/dashboard.ts";
import { CONFIG, series } from "./helpers.ts";

const SPY = series(10, (i) => 500 + i * 5, "2024-07-01");
const d = (i: number) => SPY[i]?.date ?? "";

function idea(
  ledger: Ledger,
  i: number,
  symbol: string,
  status: "alerted" | "vetoed",
  outcome?: [OutcomeStatus, number, number],
) {
  const id = `${d(i)}:${symbol}:r@x`;
  ledger.addProposal(
    {
      id,
      runId: "r",
      recipeId: "r@x",
      agent: "rico",
      symbol,
      side: "long",
      basedOn: d(i),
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
    status,
  );
  if (status === "alerted")
    ledger.addAlert({
      id: `alert:${id}`,
      proposalId: id,
      shares: 10,
      riskDollars: 5,
      outBy: "13:45",
      text: "x",
      createdAt: "",
    });
  if (outcome) {
    const [s, rr, pnl] = outcome;
    ledger.saveOutcome({
      proposalId: id,
      order: "worst",
      tradeDate: d(i + 1),
      status: s,
      fill: s === "expired" ? null : 10,
      exit: 10,
      r: rr,
      pnl,
    });
  }
  return id;
}

test("statuses read as open, hit target, hit stop, expired or out at time stop", () => {
  assert.equal(ideaStatus(null), "Open");
  const o = (status: OutcomeStatus) => ({
    proposalId: "",
    order: "worst" as const,
    tradeDate: "",
    status,
    fill: 1,
    exit: 1,
    r: 0,
    pnl: 0,
  });
  assert.equal(ideaStatus(o("target1")), "Hit target");
  assert.equal(ideaStatus(o("target2")), "Hit target");
  assert.equal(ideaStatus(o("stop")), "Hit stop");
  assert.equal(ideaStatus(o("expired")), "Expired");
  assert.equal(ideaStatus(o("no_fill")), "Expired");
  assert.equal(ideaStatus(o("close")), "Out at time stop");
});

test("the score counts alerts only and measures SPY from the first alert's planning close", () => {
  const ledger = new Ledger(":memory:");
  idea(ledger, 1, "AAA", "alerted", ["target2", 2, 100]);
  idea(ledger, 2, "BBB", "vetoed", ["stop", -1, -50]);
  idea(ledger, 3, "CCC", "alerted", ["stop", -1, -50]);
  const points = scoreSeries(ledger.graded(), CONFIG, SPY);
  assert.deepEqual(
    points.map((p) => [p.date, p.desk, Number(p.spy?.toFixed(4))]),
    [
      [d(1), 0, 0],
      [d(2), 1, Number(((510 / 505 - 1) * 100).toFixed(4))],
      [d(4), 0.5, Number(((520 / 505 - 1) * 100).toFixed(4))],
    ],
  );
  assert.deepEqual(scoreSeries([], CONFIG, SPY), []);
});

test("the dashboard lists every idea and keeps taps and pass notes off the public page", () => {
  const ledger = new Ledger(":memory:");
  const a = idea(ledger, 1, "AAA", "alerted", ["target2", 2, 100]);
  idea(ledger, 2, "BBB", "vetoed");
  ledger.addUserAction(`alert:${a}`, "pass", null);
  ledger.notePass(`alert:${a}`, "dentist appointment");
  const html = buildDashboard(ledger, CONFIG, SPY, new Date("2024-07-20T12:00:00Z"));
  for (const text of [
    "AAA",
    "BBB",
    "Hit target",
    "Open",
    "Turned down",
    "10.00–10.20",
    "9.50",
    "11.50 / 12.00",
    "+2.00R",
    "SPY",
  ])
    assert.ok(html.includes(text), `page lacks "${text}"`);
  assert.doesNotMatch(html, /dentist|passed|paper traded/i);
  assert.match(html, /<title>Desk Paper Journal<\/title>/);
});

test("the dashboard still renders with no SPY prices and no ideas", () => {
  const html = buildDashboard(new Ledger(":memory:"), CONFIG, null);
  assert.match(html, /No ideas logged yet/);
});

test("an open-anchored shadow idea shows its levels as distances from the open, and survives the ledger", () => {
  const ledger = new Ledger(":memory:");
  const id = `${d(3)}:OPN:open@x`;
  ledger.addProposal(
    {
      id,
      runId: "r",
      recipeId: "open@x",
      agent: "rico",
      symbol: "OPN",
      side: "long",
      basedOn: d(3),
      entryLow: 50,
      entryHigh: 50,
      stop: 48.5,
      target1: 53,
      target2: 53,
      atr: 1.5,
      lastClose: 50,
      avgVolume: 1e7,
      score: 1,
      why: "w",
      anchor: "open",
    },
    10,
    "shadow",
  );
  assert.equal(ledger.proposals()[0]?.anchor, "open");
  const html = buildDashboard(ledger, CONFIG, SPY, new Date("2024-07-20T12:00:00Z"));
  for (const text of ["At the open", "open − $1.50", "open + $3.00"])
    assert.ok(html.includes(text), `page lacks "${text}"`);
});

test("a ledger made before the anchor column gains it on open", () => {
  const path = join(mkdtempSync(join(tmpdir(), "ledger-")), "old.db");
  const old = new DatabaseSync(path);
  old.exec("CREATE TABLE proposals (id TEXT PRIMARY KEY, recipe_id TEXT, symbol TEXT, based_on TEXT)");
  old.close();
  const ledger = new Ledger(path);
  ledger.close();
  const check = new DatabaseSync(path);
  assert.ok(check.prepare("SELECT 1 FROM pragma_table_info('proposals') WHERE name = 'anchor'").get());
  check.close();
});

test("the lessons page lists every lesson with its sources and links back", async () => {
  const { lessonsHtml, loadLessons } = await import("../src/report/lessons.ts");
  const lessons = loadLessons();
  assert.ok(lessons.length >= 10);
  for (const l of lessons) {
    assert.ok(l.sources.length > 0, `${l.title} has a source`);
    for (const s of l.sources) assert.match(s.url, /^https:\/\//);
  }
  const html = lessonsHtml(lessons);
  assert.match(html, /<title>Desk lessons learned<\/title>/);
  assert.match(html, /href="index\.html"/);
  assert.equal((html.match(/<section class="card">/g) ?? []).length, lessons.length);
  const ledger = new Ledger(":memory:");
  assert.match(buildDashboard(ledger, CONFIG, null), /href="lessons\.html"/);
});

test("desk.json uses the feed's field names, paper only, with nothing private", async () => {
  const { deskFeed } = await import("../src/report/feed.ts");
  const { buildTicket } = await import("../src/exec/ticket.ts");
  const ledger = new Ledger(":memory:");
  const idea = {
    id: "2024-07-01:ABC:r@x",
    runId: "r",
    recipeId: "r@x",
    agent: "rico",
    symbol: "ABC",
    side: "long" as const,
    basedOn: "2024-07-01",
    entryLow: 100,
    entryHigh: 101,
    stop: 99,
    target1: 105,
    target2: 107,
    atr: 1,
    lastClose: 100,
    avgVolume: 1e7,
    score: 1,
    why: "w",
  };
  const done = buildTicket(idea, 10, CONFIG, "2024-07-01T13:00:00Z");
  const waiting = buildTicket(
    { ...idea, id: "2024-07-02:XYZ:r@x", symbol: "XYZ", basedOn: "2024-07-02" },
    5,
    CONFIG,
    "2024-07-02T13:00:00Z",
  );
  const rows = [
    {
      ticket: done,
      adapter: "paper",
      state: "settled" as const,
      note: null,
      result: {
        ticketId: done.id,
        tradeDate: "2024-07-02",
        status: "target2" as const,
        fill: 100.5,
        exit: 106,
        r: 2.5,
        pnl: 55,
      },
    },
    { ticket: waiting, adapter: "paper", state: "working" as const, note: null, result: null },
  ];
  ledger.saveMyFill(done.alertId, 100.7, 105);
  const feed = deskFeed(rows, CONFIG, null, new Date("2024-07-03T00:00:00Z"));
  assert.deepEqual(feed, {
    updated_at: "2024-07-03T00:00:00.000Z",
    paper: {
      balance: CONFIG.account.size + 55,
      open_positions: [{ symbol: "XYZ", side: "long", qty: 5, date: "2024-07-03" }],
      closed_trades: [{ symbol: "ABC", side: "long", qty: 10, price: 100.5, pnl: 55, date: "2024-07-02" }],
    },
    gate: { done: 1, target: 50 },
  });
  assert.equal("real_trades" in feed, false, "your own fills stay private");
  const withSpy = deskFeed(
    rows,
    CONFIG,
    series(10, () => 400, "2024-06-25"),
  );
  assert.deepEqual(withSpy.vs_spy, {
    desk_pct: Math.round((55 / CONFIG.account.size) * 10_000) / 100,
    spy_pct: 0,
  });
});

test("the activity panel shows each part's last run, including a run that found nothing", () => {
  const now = new Date("2026-12-14T15:30:00Z");
  const html = activitySection(
    [
      {
        kind: "intraday",
        startedAt: "2026-12-14T15:15:00Z",
        finishedAt: "2026-12-14T15:15:20Z",
        note: "ran (session): no setups on today's prices",
      },
    ],
    now,
  );
  assert.match(html, /Desk activity/);
  assert.match(html, /15 min ago/);
  assert.match(html, /no setups on today&#39;s prices|no setups on today's prices/);
  assert.match(html, /Morning scan<\/td><td>Not run yet/);
  assert.match(html, /Enable workflow/);
  // The "ago" is redone when the page opens, so an old page doesn't say "15 min ago" for good.
  assert.match(html, /<span class="ago" data-at="2026-12-14T15:15:00Z">15 min ago<\/span>/);
  assert.match(html, /<script>[\s\S]*\.ago\[data-at\][\s\S]*Date\.now\(\)/);
  assert.doesNotMatch(html, /every 15 minutes from 2:30 AM MT/);
});
