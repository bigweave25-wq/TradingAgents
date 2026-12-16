import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { type GradedRow, Ledger, type ProposalRow } from "../src/core/db.ts";
import type { Bar, DeskConfig, Outcome, Proposal, Recipe } from "../src/core/types.ts";
import type { DailyBarsProvider } from "../src/data/provider.ts";
import { cryptoScan, futuresScan } from "../src/flow/crypto.ts";
import { digestText } from "../src/flow/digest.ts";
import { morningScan } from "../src/flow/morning.ts";
import { updateGate } from "../src/lab/moodGate.ts";
import { bestWorstLine, moodCells, moodReportLines } from "../src/report/moods.ts";
import {
  atrPctSeries,
  backfillMoods,
  MOOD,
  MOOD_TODAY,
  moodHistoryStart,
  moodOn,
  moodSeries,
  moodSessions,
  moodWords,
  volOf,
} from "../src/risk/mood.ts";
import { CONFIG, fakeProvider, recipe, series } from "./helpers.ts";

/** SPY-like bars: a steady climb with a daily range of `range(i)`, so the ATR follows it. */
function spy(n: number, range: (i: number) => number, first = "2022-06-01", slope = 0.2): Bar[] {
  return series(n, (i) => 300 + i * slope, first).map((b, i) => {
    const r = range(i);
    return { ...b, high: b.close + r / 2, low: b.close - r / 2, open: b.close - slope / 2 };
  });
}

test("the mood reads only bars up to the signal day: later bars never change it", () => {
  const bars = spy(420, (i) => (i < 300 ? 2 : 2 + (i - 300) * 0.2));
  const day = (bars[330] as Bar).date;
  const mood = moodOn(bars, day, 50);
  assert.ok(mood, "enough history for a mood");
  assert.deepEqual(mood, moodOn(bars.slice(0, 331), day, 50), "the same mood with the future cut off");
  // Rewrite every later bar into a crash: the mood on `day` is still what it was.
  const crashed = bars.map((b, i) =>
    i > 330 ? { ...b, close: b.close * 0.5, high: b.close * 0.6, low: b.close * 0.4 } : b,
  );
  assert.deepEqual(moodOn(crashed, day, 50), mood);
  // The one-pass series (for the lab and back-fill) agrees with the single-day reading.
  assert.deepEqual(moodSeries(bars, 50).get(day), mood);
  // A widening range is wild against its own year; the quiet stretch before it was not.
  assert.equal(mood?.vol, "wild");
  assert.equal(mood?.trend, "up");
  assert.equal(mood?.label, "up-wild");
  const quiet = moodOn(bars, (bars[200] as Bar).date, 50);
  assert.notEqual(quiet?.vol, "wild");
  // Too little history: no mood rather than a guess.
  assert.equal(moodOn(bars.slice(0, 60), (bars[59] as Bar).date, 50), null);
  // A crypto weekend reads Friday's mood; a date weeks past the last bar reads none.
  const last = bars.at(-1) as Bar;
  const sunday = new Date(`${last.date}T00:00:00Z`);
  sunday.setUTCDate(sunday.getUTCDate() + ((7 - sunday.getUTCDay()) % 7 || 7));
  assert.deepEqual(moodOn(bars, sunday.toISOString().slice(0, 10), 50)?.date, last.date);
  assert.equal(moodOn(bars, "2030-01-01", 50), null);
});

test("the volatility bucket is a rank against the trailing year: bottom third calm, top third wild", () => {
  assert.equal(volOf(0.1), "calm");
  assert.equal(volOf(0.5), "normal");
  assert.equal(volOf(0.9), "wild");
  const atr = atrPctSeries(spy(40, () => 3));
  assert.ok(atr.length > 0 && atr.every((a) => a.pct > 0));
  // A falling range: the newest day is the calmest of its year.
  const calming = spy(400, (i) => 6 - i * 0.012);
  const m = moodOn(calming, (calming.at(-1) as Bar).date, 50);
  assert.equal(m?.vol, "calm");
  assert.equal(moodWords("down-wild"), "downtrend, wild");
  assert.equal(moodWords("caution-normal"), "caution, normal");
  assert.equal(moodWords("unknown"), "unknown");
});

const OLD_SCHEMA = `
CREATE TABLE runs (id TEXT PRIMARY KEY, kind TEXT NOT NULL, started_at TEXT NOT NULL, finished_at TEXT, note TEXT);
CREATE TABLE proposals (
  id TEXT PRIMARY KEY, run_id TEXT NOT NULL, recipe_id TEXT NOT NULL, agent TEXT NOT NULL,
  symbol TEXT NOT NULL, side TEXT NOT NULL, based_on TEXT NOT NULL,
  entry_low REAL NOT NULL, entry_high REAL NOT NULL, stop REAL NOT NULL,
  target1 REAL NOT NULL, target2 REAL NOT NULL, atr REAL NOT NULL, last_close REAL NOT NULL,
  avg_volume REAL NOT NULL, score REAL NOT NULL, why TEXT NOT NULL,
  shares INTEGER NOT NULL, status TEXT NOT NULL, created_at TEXT NOT NULL,
  UNIQUE (recipe_id, symbol, based_on)
);`;

test("an old ledger opens with a moods table, keeps its ideas, and back-fills them from bars", () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-mood-"));
  try {
    const path = join(dir, "desk.db");
    const old = new DatabaseSync(path);
    old.exec(OLD_SCHEMA);
    const insert = old.prepare(
      `INSERT INTO proposals VALUES (?, 'run', 'r@1', 'rico', 'AAA', 'long', ?, 10, 10.1, 9, 12, 13, 1, 10, 2e6, 1, 'why', 10, 'alerted', '2024-01-01')`,
    );
    const bars = spy(420, () => 2);
    const known = (bars[400] as Bar).date;
    insert.run("p-known", known);
    insert.run("p-early", "2021-01-04");
    old.close();

    const ledger = new Ledger(path);
    try {
      assert.equal(ledger.proposals().length, 2, "the old ideas are untouched");
      assert.deepEqual(
        ledger
          .untaggedProposals()
          .map((p) => p.id)
          .sort(),
        ["p-early", "p-known"],
      );
      const filled = backfillMoods(ledger, bars, 50);
      assert.deepEqual(filled, { tagged: 1, unknown: 1 });
      assert.equal(ledger.moodOf("p-known")?.label, moodOn(bars, known, 50)?.label);
      assert.equal(ledger.moodOf("p-early")?.label, "unknown", "no bars for its day: marked unknown");
      // A later back-fill with more history replaces unknown, never a known mood.
      const longer = spy(1000, () => 2, "2019-06-03");
      backfillMoods(ledger, longer, 50);
      assert.notEqual(ledger.moodOf("p-early")?.label, "unknown");
      assert.equal(ledger.moodOf("p-known")?.label, moodOn(bars, known, 50)?.label);
    } finally {
      ledger.close();
    }
    // Opening it again changes nothing.
    const again = new Ledger(path);
    assert.equal(again.moods().size, 2);
    again.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the back-fill also reads SPY bars kept in replay snapshots", () => {
  const ledger = new Ledger(":memory:");
  const bars = spy(420, () => 2);
  const p = (id: string, symbol: string, basedOn: string): Proposal => ({
    id,
    runId: "r",
    recipeId: `rec-${id}`,
    agent: "rico",
    symbol,
    side: "long",
    basedOn,
    entryLow: 10,
    entryHigh: 10.1,
    stop: 9,
    target1: 12,
    target2: 13,
    atr: 1,
    lastClose: 10,
    avgVolume: 2e6,
    score: 1,
    why: "",
  });
  ledger.addProposal(p("spy", "SPY", (bars.at(-1) as Bar).date), 1, "shadow");
  ledger.saveSnapshot("spy", recipe("x"), bars);
  ledger.addProposal(p("other", "AAA", (bars[380] as Bar).date), 1, "shadow");
  assert.equal(ledger.moodOf("other")?.label, "unknown", "no market bars this run: unknown at first");
  backfillMoods(ledger, null, 50);
  assert.equal(ledger.moodOf("other")?.label, moodOn(bars, (bars[380] as Bar).date, 50)?.label);
  ledger.close();
});

/** A market whose last bar is 2024-04-19, with SPY climbing and enough of it for a mood. */
function market(): Map<string, Bar[]> {
  const spyBars = spy(560, () => 3, "2022-04-01").filter((b) => b.date <= "2024-04-19");
  return new Map([
    ["UP1", series(80, (i) => 50 + i * 0.5)],
    ["UP2", series(80, (i) => 60 + i * 0.55)],
    ["DOWN", series(80, (i) => 120 - i * 0.5)],
    ["SPY", spyBars],
  ]);
}

const REGIME = { regime: { symbol: "SPY", days: 50 } };

/** A feed that, like the real ones, hands out only about a year of bars unless asked for an earlier start. */
function oneYear(data: Map<string, Bar[]>): DailyBarsProvider {
  const inner = fakeProvider(data);
  return {
    name: "one-year",
    dailyBars: async (symbol, start, end) => {
      const bars = await inner.dailyBars(symbol, start, end);
      return start ? bars : bars.slice(-251);
    },
  };
}

test("every idea the scans record is tagged with its mood: morning, moonshot, crypto and futures", async () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-mood-"));
  const ledger = new Ledger(":memory:");
  try {
    const data = market();
    assert.equal(data.get("SPY")?.at(-1)?.date, "2024-04-19");
    const config = {
      ...CONFIG,
      ...REGIME,
      watchlist: ["UP1", "UP2", "DOWN"],
      risk: { ...CONFIG.risk, maxCorrelation: 2, maxOpenDayTrades: 3, maxAlertsPerDay: 1 },
      moonshot: {
        riskPerTradePct: 0.25,
        maxPerDay: 1,
        minPrice: 2,
        minAvgVolume: 500_000,
        maxCandidates: 12,
        minMentions: 15,
        minDaysToCover: 5,
      },
    };
    const result = await morningScan({
      ledger,
      config,
      recipes: [
        recipe("long"),
        recipe("short", { side: "short" }),
        recipe("tight", { stopAtr: 0.5 }, "challenger"),
      ],
      provider: oneYear(data),
      alertsDir: dir,
      now: new Date("2024-07-15T12:00:00Z"),
      moonshot: { recipe: recipe("moonshot"), symbols: ["UP1"] },
    });
    assert.ok(result.mood, "the scan read the mood");
    assert.equal(JSON.parse(ledger.getState(MOOD_TODAY) ?? "null")?.label, result.mood?.label);
    const statuses = new Set(ledger.proposals().map((p) => p.status));
    assert.deepEqual([...statuses].sort(), ["alerted", "shadow", "vetoed"], "every kind of record was made");

    const crypto = series(80, (i) => 50 + i * 0.5);
    const day = crypto.at(-1)?.date ?? "";
    const side = new Map([
      ["BTC/USD", crypto],
      ["GLD", crypto.map((b) => ({ ...b }))],
      ["SPY", data.get("SPY") as Bar[]],
    ]);
    await cryptoScan({
      ledger,
      config: { ...config, crypto: { symbols: ["BTC/USD"], riskPerTradePct: 0.25, maxPerDay: 1 } },
      recipes: [recipe("long")],
      provider: oneYear(side),
      now: new Date(`${day}T23:59:00Z`),
    });
    await futuresScan({
      ledger,
      config: {
        ...config,
        futures: { standIns: { GLD: "gold futures" }, riskPerTradePct: 0.25, maxPerDay: 1 },
      },
      recipes: [recipe("long")],
      provider: oneYear(side),
      now: new Date(`${day}T23:00:00Z`),
    });
    const all = ledger.proposals();
    assert.ok(
      all.some((p) => p.recipeId.endsWith("~crypto")) && all.some((p) => p.recipeId.endsWith("~futures")),
    );
    assert.ok(
      all.some((p) => p.agent === "mo" || p.recipeId.startsWith("moonshot")),
      "a moonshot was recorded",
    );
    const moods = ledger.moods();
    for (const p of all) {
      const m = moods.get(p.id);
      assert.ok(m && m.label !== "unknown", `${p.id} (${p.status}) has a mood`);
      assert.equal(
        m.label,
        moodOn(data.get("SPY") as Bar[], p.basedOn, 50)?.label,
        "the mood of its own day",
      );
    }
    // The morning list opens with the mood in one short line.
    const head = digestText(ledger, config, [], new Date("2024-04-22T12:00:00Z")).split("\n");
    assert.equal(head[1], `Market mood: ${moodWords(result.mood?.label ?? "")}`);
  } finally {
    ledger.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("every path that records an idea reads the mood first (no scan can skip the tag)", () => {
  const src = join(import.meta.dirname, "..", "src");
  const files = (sub: string) => readdirSync(join(src, sub)).map((f) => join(sub, f));
  const recording = ["flow", "lab", "agents", "report", "exec", "risk", "engine", "data", "notify", "core"]
    .flatMap(files)
    .filter((f) => f.endsWith(".ts") && readFileSync(join(src, f), "utf8").includes(".addProposal("));
  assert.deepEqual(recording.sort(), [
    "flow/crypto.ts",
    "flow/intraday.ts",
    "flow/morning.ts",
    "flow/swing.ts",
    "lab/council.ts",
  ]);
  for (const f of recording.filter((x) => x !== "lab/council.ts")) {
    const text = readFileSync(join(src, f), "utf8");
    assert.ok(text.indexOf("readMood(") > 0, `${f} reads the mood`);
    assert.ok(text.indexOf("readMood(") < text.indexOf(".addProposal("), `${f} reads it before recording`);
  }
  // The council records only inside the morning and crypto scans, after they read the mood.
  for (const f of ["flow/morning.ts", "flow/crypto.ts"]) {
    const text = readFileSync(join(src, f), "utf8");
    assert.ok(
      text.indexOf("readMood(") < text.indexOf("councilScan({"),
      `${f} reads the mood before the council`,
    );
  }
});

const graded = (id: string, r: number): GradedRow => ({
  proposal: { id } as ProposalRow,
  alerted: true,
  worst: { fill: 10, r, tradeDate: "2024-01-02" } as Outcome,
  best: null,
});

test("the mood report counts a mood only with enough trades, and says too few otherwise", () => {
  const rows = [
    ...Array.from({ length: MOOD.minCell }, (_, i) => graded(`a${i}`, i % 3 === 0 ? -1 : 1)),
    ...Array.from({ length: MOOD.minCell }, (_, i) => graded(`b${i}`, i % 3 === 0 ? 1 : -1)),
    ...Array.from({ length: MOOD.minCell - 1 }, (_, i) => graded(`c${i}`, 3)),
  ];
  const moods = new Map(
    rows.map((g) => [
      g.proposal.id,
      {
        label: (g.proposal.id.startsWith("a")
          ? "up-calm"
          : g.proposal.id.startsWith("b")
            ? "down-wild"
            : "up-wild") as "up-calm" | "down-wild" | "up-wild",
        trend: null,
        vol: null,
        atrPct: null,
      },
    ]),
  );
  const bench = new Map([
    ["a0", { ideaPct: 2, peer: { symbol: "X", pct: 1 } } as never],
    ["a1", { ideaPct: 1, peer: { symbol: "X", pct: 2 } } as never],
  ]);
  const cells = moodCells(rows, moods, bench);
  const calm = cells.find((c) => c.mood === "up-calm");
  assert.equal(calm?.n, MOOD.minCell);
  assert.equal(calm?.vsRandomPct, 0);
  assert.equal(calm?.vsRandomN, 2);
  const line = bestWorstLine("long", cells);
  assert.match(line, /best in uptrend, calm: \+0\.33R over 15, won 67%, \+0\.00% vs a random peer over 2/);
  assert.match(line, /worst in downtrend, wild: -0\.33R over 15/);
  assert.doesNotMatch(line, /uptrend, wild/, "14 trades is too few, however good");
  assert.match(
    bestWorstLine("tiny", moodCells(rows.slice(-3), moods)),
    /too few in any one mood \(needs 15; most is 3/,
  );
  const report = moodReportLines({
    today: "up-calm",
    strategies: [{ name: "long", cells }],
    seats: [],
    unknown: 2,
  });
  assert.match(report[1] ?? "", /Today: uptrend, calm/);
  assert.match(report.at(-1) ?? "", /2 graded ideas have no mood/);
});

test("a day's mood is the same from a year and a half of bars or five years: the live scans and the lab agree", () => {
  // A long climb, a gentle slide to just under the 200-day average (never 2% under), then sideways: the
  // trend dial's state depends on where its walk starts, so a walk from the first bar would differ.
  let px = 300;
  const bars = series(
    1300,
    (i) => {
      if (i < 700) px *= 1.001;
      else if (i < 780) px *= 0.9993;
      return px;
    },
    "2020-01-01",
  ).map((b, i) => {
    const r = 2 + (i % 7) * 0.3 + (i % 50 < 10 ? 2 : 0);
    return { ...b, high: b.close + r, low: b.close - r };
  });
  const days = 200;
  const full = moodSeries(bars, days);
  for (const len of [moodSessions(days), moodSessions(days) + 37, 700]) {
    const short = moodSeries(bars.slice(-len), days);
    assert.ok(short.size > 0, `a mood from ${len} bars`);
    for (const [date, m] of short) assert.deepEqual(m, full.get(date), `${date} from ${len} bars`);
  }
  // Short of the full stretch: no mood rather than a different one.
  assert.equal(moodSeries(bars.slice(-(moodSessions(days) - 1)), days).size, 0);
  assert.ok(moodHistoryStart("2024-06-28", days) <= (bars.at(-moodSessions(days)) as Bar).date);
});

/** The morning scan on market(), with the mood gate holding `recipeId` back in today's mood. */
async function gatedMorning(recipes: Recipe[], held: Recipe, extra: Partial<DeskConfig> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "desk-gate-"));
  const ledger = new Ledger(":memory:");
  const data = market();
  const label = moodOn(data.get("SPY") as Bar[], "2024-04-19", 50)?.label;
  assert.ok(label, "a mood to hold it back in");
  updateGate(ledger, { [held.id]: { [label]: `held back in today's mood: test` } }, "2024-04-01");
  const config: DeskConfig = {
    ...CONFIG,
    ...REGIME,
    watchlist: ["UP1", "UP2", "DOWN"],
    risk: { ...CONFIG.risk, maxCorrelation: 2, maxOpenDayTrades: 3, maxAlertsPerDay: 3 },
    ...extra,
  };
  const result = await morningScan({
    ledger,
    config,
    recipes,
    provider: oneYear(data),
    alertsDir: dir,
    now: new Date("2024-07-15T12:00:00Z"),
  });
  const file = result.alertFile ? readFileSync(result.alertFile, "utf8") : "";
  return {
    ledger,
    result,
    file,
    done: () => {
      ledger.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("a champion the mood gate holds back sends no alert: its ideas are graded in shadow with the reason", async () => {
  const long = recipe("long");
  const free = await gatedMorning([long], recipe("other"));
  try {
    assert.ok(free.result.alerts.length > 0, "without a hold, the champion alerts");
  } finally {
    free.done();
  }
  const { ledger, result, file, done } = await gatedMorning([long], long);
  try {
    assert.equal(result.alerts.length, 0, "no alert from a held champion");
    assert.ok(result.heldBack?.length, "the scan lists what it held back");
    for (const h of result.heldBack ?? []) {
      assert.equal(ledger.proposal(h.proposal.id)?.status, "shadow");
      assert.ok(ledger.verdicts(h.proposal.id).some((v) => v.reason === "held back in today's mood: test"));
    }
    assert.match(file, /Held back by the mood gate/);
  } finally {
    done();
  }
});

test("an idea the risk desk turns down is recorded as turned down, not as a mood-gate save", async () => {
  // Shorts are off, and the short champion is also held back in today's mood.
  const short = recipe("short", { side: "short" });
  const { ledger, result, done } = await gatedMorning([short], short, {
    shorts: { enabled: false },
  });
  try {
    const shorts = ledger.proposals().filter((p) => p.recipeId === short.id);
    assert.ok(shorts.length > 0, "the short champion had an idea");
    for (const p of shorts) {
      assert.equal(p.status, "vetoed");
      assert.ok(ledger.verdicts(p.id).some((v) => v.kind === "veto" && /shorts are off/.test(v.reason)));
      assert.ok(!ledger.verdicts(p.id).some((v) => v.reason.startsWith("held back")));
    }
    assert.equal(result.heldBack?.length ?? 0, 0, "the gate takes no credit for it");
  } finally {
    done();
  }
});
