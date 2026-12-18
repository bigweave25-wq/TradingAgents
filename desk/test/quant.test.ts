import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  lastImproveSlot,
  QUANT_HOLD_DAYS,
  type QuantPick,
  type QuantPicksFile,
  quantPlan,
  quantProposal,
  quantWeekly,
  readQuantPicks,
} from "../src/agents/quinn.ts";
import { nextTradingDay } from "../src/core/calendar.ts";
import { ConfigError, DESK_ROOT, loadConfig } from "../src/core/config.ts";
import { Ledger } from "../src/core/db.ts";
import type { Bar, DeskConfig, QuantSettings } from "../src/core/types.ts";
import { morningScan } from "../src/flow/morning.ts";
import { holdsOf, review } from "../src/flow/review.ts";
import { chunk, MESSAGE_MAX } from "../src/notify/outbox.ts";
import { appFeed } from "../src/report/app.ts";
import { buildDashboard, publicIdeas } from "../src/report/dashboard.ts";
import { CONFIG as BASE, bar, fakeProvider, recipe, series } from "./helpers.ts";

// Each fixture stock follows its trend with its own small, made-up wiggle, so the stocks do not move as one:
// the linked-trade check has its own tests, so it is off here.
const CONFIG: DeskConfig = { ...BASE, risk: { ...BASE.risk, maxCorrelation: 2, maxOpenDayTrades: 3 } };
const NOW = new Date("2024-07-15T12:00:00Z");

function market(): Map<string, Bar[]> {
  return new Map([
    ["UP1", series(80, (i) => (50 + i * 0.5) * (1 + 0.005 * Math.sin(i * 0.5 + 0.0)))],
    ["UP2", series(80, (i) => (60 + i * 0.55) * (1 + 0.005 * Math.sin(i * 0.87 + 1.1)))],
    ["UP3", series(80, (i) => (70 + i * 0.6) * (1 + 0.005 * Math.sin(i * 1.24 + 2.2)))],
    ["UP4", series(80, (i) => (80 + i * 0.65) * (1 + 0.005 * Math.sin(i * 1.61 + 3.3)))],
    ["DOWN", series(80, (i) => (120 - i * 0.5) * (1 + 0.005 * Math.sin(i * 1.98 + 4.4)))],
    ["FLAT", series(80, () => 40)],
    ["SPY", series(80, (i) => (400 + i) * (1 + 0.005 * Math.sin(i * 2.72 + 6.6)))],
  ]);
}

const lastBar = (data: Map<string, Bar[]>, s: string) => data.get(s)?.at(-1) as Bar;

function pick(data: Map<string, Bar[]>, symbol: string, side: "long" | "short" = "long", r = 0.5): QuantPick {
  const close = lastBar(data, symbol).close;
  return {
    symbol,
    side,
    predicted_r: r,
    band: "90-95%",
    band_avg_r: 0.07,
    band_win: 0.29,
    close,
    atr20: 2,
    stop: side === "long" ? close - 4 : close + 4,
    exit: {
      name: "donch",
      rule: "stop 2 ATR below the entry; out at the close when it closes below the prior 20-day low (120 days at most)",
    },
    tier: "large",
    top_reasons: [{ feature: "atrp", contribution: 0.45 }],
  };
}

function picksFile(data: Map<string, Bar[]>, over: Partial<QuantPicksFile> = {}): QuantPicksFile {
  return {
    version: 1,
    status: "unproven",
    trained_through: lastBar(data, "UP1").date,
    session: lastBar(data, "UP1").date,
    picks: [pick(data, "UP1", "long", 0.6), pick(data, "UP2", "long", 0.5), pick(data, "UP3", "long", 0.4)],
    stats: {
      walkForward: { trades: 1618, avgR: 0.42, winRate: 0.33, vsRandomR: 0.18 },
      holdout: { trades: 205, avgR: 0.03 },
      badYearR: -17.4,
      yearsUp: 0.91,
      randomAsGood: 0,
      live: { trades: 0, avgR: null },
    },
    ...over,
  };
}

interface Desk {
  ledger: Ledger;
  dir: string;
  data: Map<string, Bar[]>;
  config: (q?: Partial<QuantSettings>, extra?: Partial<DeskConfig>) => DeskConfig;
  write: (file: unknown) => void;
}

function withDesk(fn: (d: Desk) => Promise<void>): () => Promise<void> {
  return async () => {
    const dir = mkdtempSync(join(tmpdir(), "quant-"));
    const ledger = new Ledger(":memory:");
    const picksPath = join(dir, "state", "picks.json");
    try {
      await fn({
        ledger,
        dir,
        data: market(),
        config: (q = {}, extra = {}) => ({
          ...CONFIG,
          ...extra,
          quant: { enabled: true, picksPath, alerts: false, maxPerDay: 2, ...q },
        }),
        write: (file) => {
          rmSync(join(dir, "state"), { recursive: true, force: true });
          mkdirSync(join(dir, "state"), { recursive: true });
          writeFileSync(picksPath, typeof file === "string" ? file : JSON.stringify(file));
        },
      });
    } finally {
      ledger.close();
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

const scan = (d: Desk, config: DeskConfig, recipes = [] as ReturnType<typeof recipe>[]) =>
  morningScan({
    ledger: d.ledger,
    config,
    recipes,
    provider: fakeProvider(d.data),
    alertsDir: join(d.dir, "alerts"),
    now: NOW,
  });

const quantRows = (ledger: Ledger) => ledger.proposals().filter((p) => p.recipeId.startsWith("quant@"));

test("desk.json's quant block is validated like the others", () => {
  const dir = mkdtempSync(join(tmpdir(), "quant-config-"));
  try {
    const base = JSON.parse(readFileSync(join(DESK_ROOT, "config", "desk.json"), "utf8"));
    assert.deepEqual(base.quant, {
      enabled: true,
      picksPath: "quant-state/picks.json",
      alerts: false,
      maxPerDay: 3,
    });
    const load = (quant: unknown) => {
      const path = join(dir, "desk.json");
      writeFileSync(path, JSON.stringify({ ...base, quant }));
      return loadConfig(path);
    };
    assert.equal(load(base.quant).quant?.alerts, false);
    const { quant: _q, ...without } = base;
    writeFileSync(join(dir, "none.json"), JSON.stringify(without));
    assert.equal(loadConfig(join(dir, "none.json")).quant, undefined, "optional");
    for (const [bad, why] of [
      [{ ...base.quant, enabled: "yes" }, /quant\.enabled/],
      [{ ...base.quant, alerts: undefined }, /quant\.alerts/],
      [{ ...base.quant, picksPath: "" }, /quant\.picksPath/],
      [{ ...base.quant, picksPath: "picks.txt" }, /quant\.picksPath/],
      [{ ...base.quant, maxPerDay: 1.5 }, /quant\.maxPerDay/],
      [{ ...base.quant, maxPerDay: 11 }, /quant\.maxPerDay/],
    ] as const)
      assert.throws(
        () => load(bad),
        (e: Error) => e instanceof ConfigError && why.test(e.message),
      );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test(
  "with alerts off, Quinn's picks are recorded and graded in shadow: never alerted, never ticketed",
  withDesk(async (d) => {
    d.write(picksFile(d.data));
    const config = d.config();
    const result = await scan(d, config);
    assert.equal(result.quant?.shadow, 2, "maxPerDay 2 of the 3 picks, strongest first");
    assert.equal(result.alerts.length, 0);
    assert.equal(result.tickets.length, 0);
    assert.equal(d.ledger.tickets().length, 0);
    const rows = quantRows(d.ledger);
    assert.deepEqual(rows.map((p) => p.symbol).sort(), ["UP1", "UP2"]);
    for (const p of rows) {
      assert.equal(p.status, "shadow");
      assert.equal(p.recipeId, "quant@v1");
      assert.equal(p.agent, "quinn");
      assert.equal(p.id, `${result.session}:${p.symbol}:quant@v1`);
      assert.equal(p.anchor, "open", "entered at the next open, as the quant enters");
      assert.equal(p.exit, "trail");
      assert.match(p.why, /Quinn \(quant v1, unproven\): predicted \+0\.\d+R/);
      assert.match(p.why, /graded here over 10 sessions/);
    }
    assert.match(
      d.ledger
        .verdicts(rows[0]?.id ?? "")
        .map((v) => v.reason)
        .join(" "),
      /quant pick \(quant\.alerts is off\): graded in shadow, never alerted/,
    );
    assert.match(result.quant?.note ?? "", /quant v1 \(unproven\): 3 picks .* 2 logged in shadow/);

    // A second scan of the same session logs nothing twice.
    const again = await scan(d, config);
    assert.equal(again.quant?.repeats, 2);
    assert.equal(quantRows(d.ledger).length, 2);

    // Graded over QUANT_HOLD_DAYS sessions: not before every one is in.
    const extend = (n: number) => {
      for (const [, bars] of d.data) {
        for (let i = 0; i < n; i++) {
          const last = bars.at(-1) as Bar;
          const next = new Date(`${last.date}T12:00:00Z`);
          do next.setUTCDate(next.getUTCDate() + 1);
          while (next.getUTCDay() === 0 || next.getUTCDay() === 6);
          const c = last.close + 0.5;
          bars.push(bar(next.toISOString().slice(0, 10), c - 0.2, c + 1, c - 1, c));
        }
      }
    };
    extend(QUANT_HOLD_DAYS - 1);
    const holdOf = holdsOf([]);
    let graded = await review(d.ledger, config, fakeProvider(d.data), NOW, null, holdOf);
    assert.equal(graded.graded.length, 0, "9 of 10 sessions: still open");
    extend(1);
    graded = await review(d.ledger, config, fakeProvider(d.data), NOW, null, holdOf);
    assert.equal(graded.graded.length, 2);
    for (const g of graded.graded) {
      assert.notEqual(g.worst.fill, null);
      assert.ok(g.worst.r > 0, "a steady climb, trailed: a winner");
    }
  }),
);

test("quant ids hold QUANT_HOLD_DAYS sessions for grading; each exit maps to the closest desk rule", () => {
  const holdOf = holdsOf([]);
  assert.equal(holdOf("quant@v1"), QUANT_HOLD_DAYS);
  assert.equal(holdOf("quant@v12"), QUANT_HOLD_DAYS);
  assert.equal(holdOf("quant@vx"), 1);
  assert.equal(holdOf("council-h3"), 3);
  assert.deepEqual(
    { exit: quantPlan("fixed10").exit, t1: quantPlan("fixed10").target1R },
    { exit: undefined, t1: 3 },
    "fixed10: all out at +3R, else at the close of session 10",
  );
  assert.equal(quantPlan("half_be").breakEvenR, 1);
  for (const name of ["donch", "chand", "half_be", "something-new"])
    assert.equal(quantPlan(name).exit, "trail", name);
  const data = market();
  const file = picksFile(data);
  const fixed = quantProposal(
    file,
    { ...pick(data, "UP1"), exit: { name: "fixed10", rule: "x" } },
    "r",
    null,
  );
  assert.equal(fixed.target1, fixed.target2);
  assert.equal(Math.round((fixed.target1 - fixed.entryHigh) / (fixed.entryHigh - fixed.stop)), 3);
  assert.equal(fixed.avgVolume, 0, "no bars: no average volume, so the Risk Desk's volume floor says no");
});

test(
  "alerts on: only a proven formula's picks go through the Risk Desk and the alert path",
  withDesk(async (d) => {
    for (const status of ["unproven", "benched"]) {
      const ledger = new Ledger(":memory:");
      d.write(picksFile(d.data, { status }));
      const result = await scan({ ...d, ledger }, d.config({ alerts: true }));
      assert.equal(result.alerts.length, 0, status);
      assert.equal(result.quant?.shadow, 2, status);
      assert.match(
        ledger
          .verdicts(quantRows(ledger)[0]?.id ?? "")
          .map((v) => v.reason)
          .join(" "),
        new RegExp(`status is ${status}: only a proven one may alert`),
      );
      ledger.close();
    }
    d.write(picksFile(d.data, { status: "proven" }));
    const result = await scan(d, d.config({ alerts: true }));
    assert.equal(result.quant?.alerts, 2);
    assert.equal(result.alerts.length, 2);
    assert.equal(result.tickets.length, 2, "the same path as Rico's ideas: a paper ticket each");
    assert.match(result.alerts[0]?.text ?? "", /from Quinn/);
    assert.ok(quantRows(d.ledger).every((p) => p.status === "alerted"));
  }),
);

test(
  "alerts on: every veto still stands, and the daily budget goes to Rico's ideas first",
  withDesk(async (d) => {
    d.write(picksFile(d.data, { status: "proven" }));
    d.ledger.setState("kill_switch", "on");
    const killed = await scan(d, d.config({ alerts: true }));
    assert.equal(killed.alerts.length, 0);
    assert.equal(killed.quant?.vetoed, 2);
    assert.ok(quantRows(d.ledger).every((p) => p.status === "vetoed"));
    const ledger = new Ledger(":memory:");
    // Three champion longs from Rico spend the budget of 3 first.
    const result = await scan({ ...d, ledger }, d.config({ alerts: true }), [recipe("long")]);
    assert.equal(result.alerts.filter((a) => a.proposalId.endsWith(":quant@v1")).length, 0);
    assert.ok(
      result.vetoed.some(
        (v) => v.proposal.recipeId === "quant@v1" && v.reasons.some((r) => /budget/.test(r)),
      ),
    );
    ledger.close();
  }),
);

test(
  "Quinn's picks get a market mood like every idea the ledger records, in shadow and alerted",
  withDesk(async (d) => {
    // The mood needs a year of SPY's history; the shared fixture's 80 bars are too few for it. Same last
    // day as the fixture, 320 weekdays further back.
    const back = new Date("2024-01-01T12:00:00Z");
    for (let n = 0; n < 320; ) {
      back.setUTCDate(back.getUTCDate() - 1);
      if (back.getUTCDay() !== 0 && back.getUTCDay() !== 6) n++;
    }
    d.data.set(
      "SPY",
      series(400, (i) => 300 + i * 0.5, back.toISOString().slice(0, 10)),
    );
    d.write(picksFile(d.data, { status: "proven" }));
    const regime = { regime: { symbol: "SPY", days: 50 } };
    await scan(d, d.config({}, regime));
    const shadow = quantRows(d.ledger);
    assert.equal(shadow.length, 2);
    for (const p of shadow) {
      const mood = d.ledger.moodOf(p.id);
      assert.ok(mood, `${p.symbol} has a mood row`);
      assert.notEqual(mood.label, "unknown", `${p.symbol}: tagged with the mood of its signal day`);
    }
    const ledger = new Ledger(":memory:");
    const result = await scan({ ...d, ledger }, d.config({ alerts: true }, regime));
    assert.equal(result.quant?.alerts, 2);
    for (const p of quantRows(ledger)) assert.notEqual(ledger.moodOf(p.id)?.label, "unknown", p.symbol);
    ledger.close();
  }),
);

test(
  "the shorts switch: a short pick is graded in shadow, and turned down when alerts are on",
  withDesk(async (d) => {
    const short = picksFile(d.data, { status: "proven", picks: [pick(d.data, "DOWN", "short")] });
    d.write(short);
    const off = { shorts: { enabled: false, minAccount: 5000 } };
    // Alerts off: recorded in shadow, the shorts reason on its record.
    let result = await scan(d, d.config({}, off));
    assert.equal(result.quant?.shadow, 1);
    const row = quantRows(d.ledger)[0];
    assert.equal(row?.side, "short");
    assert.ok((row?.stop ?? 0) > (row?.entryHigh ?? 0));
    assert.match(
      d.ledger
        .verdicts(row?.id ?? "")
        .map((v) => v.reason)
        .join(" "),
      /shorts are off until the real account holds \$5,000/,
    );
    // Alerts on, shorts off: the Risk Desk turns it down.
    let ledger = new Ledger(":memory:");
    result = await scan({ ...d, ledger }, d.config({ alerts: true }, off));
    assert.equal(result.alerts.length, 0);
    assert.ok(result.vetoed[0]?.reasons.includes("shorts are off until the real account holds $5,000"));
    ledger.close();
    // Alerts on, shorts on: it can go out.
    ledger = new Ledger(":memory:");
    result = await scan({ ...d, ledger }, d.config({ alerts: true }, { shorts: { enabled: true } }));
    assert.equal(result.quant?.alerts, 1);
    assert.match(result.alerts[0]?.text ?? "", /SELL SHORT|SHORT/);
    ledger.close();
  }),
);

test(
  "a missing, stale or broken picks file is a line in the log, and the scan carries on",
  withDesk(async (d) => {
    const rico = [recipe("long")];
    let result = await scan(d, d.config(), rico);
    assert.match(result.quant?.note ?? "", /no quant picks file at .*picks\.json; carrying on without them/);
    assert.ok(result.alerts.length > 0, "Rico's alerts still go out");
    assert.equal(quantRows(d.ledger).length, 0);

    const ledger = new Ledger(":memory:");
    const stale = picksFile(d.data, { session: d.data.get("UP1")?.at(-2)?.date ?? "" });
    d.write(stale);
    result = await scan({ ...d, ledger }, d.config());
    assert.match(result.quant?.note ?? "", /stale, skipped/);
    assert.equal(quantRows(ledger).length, 0);
    // The champion's numbers are still kept for the app.
    assert.match(ledger.getState("quant:summary") ?? "", /"status":"unproven"/);

    for (const broken of ["{not json", JSON.stringify({ picks: [] })]) {
      d.write(broken);
      result = await scan({ ...d, ledger }, d.config());
      assert.match(result.quant?.note ?? "", /could not be read|not in the expected shape/);
      assert.equal(quantRows(ledger).length, 0);
    }
    ledger.close();

    // Switched off: the file isn't read at all.
    d.write(picksFile(d.data));
    result = await scan(d, d.config({ enabled: false }));
    assert.equal(result.quant, undefined);
  }),
);

test("readQuantPicks drops malformed picks and keeps the rest", () => {
  const dir = mkdtempSync(join(tmpdir(), "quant-read-"));
  try {
    const data = market();
    const file = picksFile(data);
    const path = join(dir, "picks.json");
    writeFileSync(
      path,
      JSON.stringify({
        ...file,
        picks: [...file.picks, { symbol: "bad sym", side: "long" }, { symbol: "X" }],
      }),
    );
    const read = readQuantPicks(path);
    assert.equal(read.file?.picks.length, 3);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test(
  "the weekly report carries the top of Quinn's report.md, split safely, and the app feed its honest numbers",
  withDesk(async (d) => {
    const config = d.config();
    d.write(picksFile(d.data));
    assert.equal(quantWeekly(d.config({ enabled: false })), null);
    assert.match(quantWeekly(config) ?? "", /no weekly report found/);
    const bullets = Array.from({ length: 30 }, (_, i) => `- line ${i} **bold** ${"x".repeat(300)}`);
    const report = [
      "# Quant desk: weekly self-improvement report",
      "",
      "Run 2026-12-12 on daily bars through 2026-12-11 (1,524 symbols). 12 challengers tried this run.",
      "",
      "## What changed",
      "",
      ...bullets,
      "",
      "## The champion: version 2, proven",
      "",
      "Status proven: passed every gate and then its shadow trial. ",
      "Its honest numbers (same code as every challenger):",
      "",
      "- **Walk-forward** (2019-01-02 to 2025-12-15): 1,618 trades.",
      "- **Holdout** (the most recent 12 months): 205 trades.",
      "- **Monte Carlo** (1,000 made-up years): a bad year -29R.",
      "- **Random picks** from the same candidates: p 0.046.",
      "",
      "What a score's rank among the day's ideas has meant on the unseen years:",
      "",
      "| rank band | ideas | avg R |",
      "|---|---:|---:|",
      "",
      "## Challengers tried this run",
      "",
      "| change | its avg R |",
      "Gates that stopped them: paired_t: 12.",
    ].join("\n");
    const path = join(d.dir, "state", "report.md");
    writeFileSync(path, report);
    // Saturday 2026-12-12 at 09:23 UTC, the league report: this week's run wrote it this morning.
    const text = quantWeekly(config, new Date("2026-12-12T09:23:00Z")) ?? "";
    const lines = text.split("\n");
    assert.equal(lines[0], "QUANT DESK (Quinn), from its weekly report:");
    assert.equal(lines[1], "Quant desk: weekly self-improvement report");
    // Every change this week, however many, and every honest number: chosen by heading, never cut by count.
    for (const i of [0, 29]) assert.ok(text.includes(`- line ${i} bold`), `bullet ${i}`);
    for (const label of ["Walk-forward", "Holdout", "Monte Carlo", "Random picks"])
      assert.ok(text.includes(`- ${label} (`) || text.includes(`- ${label} from`), label);
    assert.ok(
      !text.includes("Challengers") && !text.includes("Gates that stopped") && !text.includes("What a score"),
    );
    assert.ok(!text.includes("|") && !text.includes("**") && !text.includes("#"));
    assert.ok(!text.includes("days ago"), "this week's report is not stale");
    for (const m of chunk(["WEEKLY LEAGUE REPORT", "x".repeat(3000), text]))
      assert.ok(m.length <= MESSAGE_MAX);
    // A week later this Saturday's improve run failed: last week's report is only 7.1 days old, but it is
    // from before this week's slot, so it must say so.
    utimesSync(path, new Date("2026-12-12T06:45:00Z"), new Date("2026-12-12T06:45:00Z"));
    assert.match(
      quantWeekly(config, new Date("2026-12-19T09:23:00Z")) ?? "",
      /report is from 2026-12-12, 7 days ago: this week's improve run \(Saturday 2026-12-19\) has not replaced it/,
    );
    // On the Friday before, it was still the latest report.
    assert.ok(!(quantWeekly(config, new Date("2026-12-18T20:00:00Z")) ?? "").includes("days ago"));
    assert.equal(lastImproveSlot(new Date("2026-12-19T06:40:00Z")), "2026-12-12");
    assert.equal(lastImproveSlot(new Date("2026-12-19T06:41:00Z")), "2026-12-19");

    // The app feed: the champion's numbers (saved by the morning scan) and the desk's own grades.
    await scan(d, config);
    const summary = JSON.parse(d.ledger.getState("quant:summary") ?? "null");
    const feed = appFeed({
      ideas: d.ledger.proposals(),
      graded: d.ledger.graded(),
      tickets: [],
      config,
      spy: null,
      ivan: [],
      market: null,
      bars: new Map(),
      quant: summary,
      now: NOW,
    });
    assert.equal(feed.quant?.status, "unproven");
    assert.equal(feed.quant?.stats?.walkForward?.trades, 1618);
    assert.equal(feed.quant?.desk.graded, 0);
    assert.ok(!JSON.stringify(feed.quant).includes("UP1"), "no tickers in the public feed's quant block");
    const empty = {
      ideas: [],
      graded: [],
      tickets: [],
      config,
      spy: null,
      ivan: [],
      market: null,
      bars: new Map(),
    };
    assert.equal(appFeed(empty).quant, null);
  }),
);

test(
  "Quinn's shadow picks stay off the public dashboard until their trade day is over",
  withDesk(async (d) => {
    const config = d.config();
    d.write(picksFile(d.data));
    await scan(d, config);
    const rows = quantRows(d.ledger);
    assert.ok(rows.length > 0 && rows.every((p) => p.status === "shadow"));
    const sym = (s: string) => `<td class="sym">${s}</td>`;
    const tradeDay = nextTradingDay(rows[0]?.basedOn ?? "");
    // The morning scan logs them before the open, and the page is published right after.
    const before = buildDashboard(d.ledger, config, null, new Date(`${tradeDay}T12:15:00Z`));
    for (const p of rows) assert.ok(!before.includes(sym(p.symbol)), `${p.symbol} is public before the open`);
    assert.equal(publicIdeas(d.ledger.proposals(), new Date(`${tradeDay}T23:59:00Z`)).length, 0);
    // Once the trade day is over, the record is public like every other shadow idea.
    const after = buildDashboard(d.ledger, config, null, new Date(`${nextTradingDay(tradeDay)}T12:15:00Z`));
    for (const p of rows) assert.ok(after.includes(sym(p.symbol)), `${p.symbol} shows after its trade day`);
  }),
);
