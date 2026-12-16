import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  moonshotRecipe,
  parseBuzz,
  parseShortInterest,
  rankCandidates,
  scoutMoonshots,
  shortFileDates,
} from "../src/agents/moonshot.ts";
import { bucketOf } from "../src/core/buckets.ts";
import { Ledger } from "../src/core/db.ts";
import { checkMoonshotRequest, GuardError } from "../src/core/guard.ts";
import type { Bar, DeskConfig, MoonshotSettings } from "../src/core/types.ts";
import { runSetup } from "../src/engine/setups.ts";
import { bucketRecord, gateScore } from "../src/exec/engine.ts";
import { morningScan } from "../src/flow/morning.ts";
import { deskState } from "../src/flow/state.ts";
import { bucketsSection } from "../src/report/dashboard.ts";
import { rule, ruleMoonshot } from "../src/risk/riskDesk.ts";
import { CONFIG, fakeProvider, series } from "./helpers.ts";

const MOON: MoonshotSettings = {
  riskPerTradePct: 0.25,
  maxPerDay: 1,
  minPrice: 2,
  minAvgVolume: 500_000,
  maxCandidates: 12,
  minMentions: 15,
  minDaysToCover: 5,
};
const DESK: DeskConfig = { ...CONFIG, watchlist: ["FLAT"], moonshot: MOON };
const RECIPE = moonshotRecipe(MOON);

const FINRA = [
  '"accountingYearMonthNumber"|"symbolCode"|"issueName"|"issuerServicesGroupExchangeCode"|"marketClassCode"|"currentShortPositionQuantity"|"previousShortPositionQuantity"|"stockSplitFlag"|"averageDailyVolumeQuantity"|"daysToCoverQuantity"|"revisionFlag"|"changePercent"|"changePreviousNumber"|"settlementDate"',
  '"20261130"|"SQZ"|"Squeeze Co"|"A"|"NYSE"|"9000000"|"6000000"||"1000000"|"9.00"||"50.00"|"3000000"|"2026-11-30"',
  '"20261130"|"MEME"|"Meme Inc"|"A"|"NYSE"|"5000000"|"5000000"||"800000"|"6.25"||"0.00"|"0"|"2026-11-30"',
  '"20261130"|"THIN"|"Thin Corp"|"A"|"NYSE"|"900000"|"900000"||"100000"|"9.00"||"0.00"|"0"|"2026-11-30"',
  '"20261130"|"BRK.A"|"Odd Symbol"|"A"|"NYSE"|"1"|"1"||"1"|"1.00"||"0.00"|"0"|"2026-11-30"',
].join("\n");

const BUZZ = {
  results: [
    { rank: 1, ticker: "MEME", name: "Meme Inc", mentions: "120", upvotes: "900", mentions_24h_ago: "40" },
    { rank: 2, ticker: "FLAT", name: "On the watch list", mentions: "80", mentions_24h_ago: "70" },
    { rank: 3, ticker: "QUIET", name: "Quiet", mentions: "4", mentions_24h_ago: "3" },
    { rank: 4, ticker: "$$$", name: "Junk", mentions: "50", mentions_24h_ago: "1" },
  ],
};

test("Mo reads Reddit buzz and FINRA's short-interest file", () => {
  const buzz = parseBuzz(BUZZ);
  assert.deepEqual(
    buzz.map((b) => [b.ticker, b.mentions, b.mentions24hAgo]),
    [
      ["MEME", 120, 40],
      ["FLAT", 80, 70],
      ["QUIET", 4, 3],
    ],
  );
  const shorts = parseShortInterest(FINRA);
  assert.deepEqual(shorts.get("SQZ"), {
    symbol: "SQZ",
    shortShares: 9_000_000,
    avgVolume: 1_000_000,
    daysToCover: 9,
    changePct: 50,
  });
  assert.equal(shorts.has("BRK.A"), false);
  assert.equal(parseShortInterest("not a file").size, 0);
});

test("the short-interest file is looked for on FINRA's settlement dates, newest first", () => {
  // Nov 15 2026 is a Sunday, so mid-month settles Friday the 13th; December's dates are too new.
  assert.deepEqual(shortFileDates("2026-12-14").slice(0, 3), ["2026-11-30", "2026-11-13", "2026-10-30"]);
});

test("candidates rank buzz and short interest, skip the watch list, and keep thin shorts out", () => {
  const ranked = rankCandidates(parseBuzz(BUZZ), parseShortInterest(FINRA), MOON, new Set(["FLAT"]));
  assert.deepEqual(
    ranked.map((c) => c.symbol),
    ["MEME", "SQZ"],
  );
  const meme = ranked[0];
  assert.ok(meme);
  assert.match(meme.reasons.join("; "), /120 Reddit mentions.*up 3\.0x in a day.*6\.3 days to cover/);
  assert.match(ranked[1]?.reasons.join("; ") ?? "", /9\.0 days to cover; shares short up 50%/);
});

test("Mo's scout survives a missing FINRA file and stores its list", async () => {
  const ledger = new Ledger(":memory:");
  try {
    const asked: string[] = [];
    const fetcher = async (url: string) => {
      asked.push(url);
      if (url.includes("apewisdom")) return new Response(JSON.stringify(BUZZ));
      if (url.endsWith("shrt20261130.csv")) return new Response("missing", { status: 404 });
      return new Response(FINRA);
    };
    const scan = await scoutMoonshots(MOON, { today: "2026-12-14", fetcher, ledger, exclude: new Set() });
    assert.equal(scan.shortDate, "2026-11-13");
    assert.deepEqual(scan.errors, []);
    assert.ok(scan.candidates.some((c) => c.symbol === "SQZ"));
    assert.ok(asked.every((u) => checkMoonshotRequest(u)));
    assert.ok(ledger.getState("moonshot:last"));

    const down = await scoutMoonshots(MOON, {
      today: "2026-12-14",
      fetcher: async () => {
        throw new Error("offline");
      },
    });
    assert.equal(down.candidates.length, 0);
    assert.equal(down.errors.length, 2);
  } finally {
    ledger.close();
  }
});

test("the guard lets the moonshot scout read only its two sources", () => {
  checkMoonshotRequest("https://apewisdom.io/api/v1.0/filter/all-stocks");
  checkMoonshotRequest("https://cdn.finra.org/equity/otcmarket/biweekly/shrt20261130.csv");
  for (const [url, method] of [
    ["https://apewisdom.io/api/v1.0/filter/all-stocks", "POST"],
    ["http://apewisdom.io/api/v1.0/filter/all-stocks", "GET"],
    ["https://apewisdom.io/login", "GET"],
    ["https://cdn.finra.org/equity/otcmarket/biweekly/../../secret", "GET"],
    ["https://www.reddit.com/r/wallstreetbets.json", "GET"],
    ["https://paper-api.example.com/v2/orders", "GET"],
  ] as const) {
    assert.throws(() => checkMoonshotRequest(url, method), GuardError, url);
  }
});

/** Steady climb, then a last day on four times the volume, near the high. */
function surging(volume: number): Bar[] {
  const bars = series(60, (i) => 50 + i * 0.5);
  const last = bars[bars.length - 1] as Bar;
  bars[bars.length - 1] = { ...last, volume };
  return bars;
}

test("the moonshot setup needs a volume surge, and moonshots are long only", () => {
  assert.ok(runSetup("SQZ", surging(8e6), RECIPE));
  assert.equal(runSetup("SQZ", surging(2e6), RECIPE), null);
  const short = { ...RECIPE, genes: { ...RECIPE.genes, side: "short" as const } };
  assert.equal(runSetup("SQZ", surging(8e6), short), null);
});

test("moonshots are sized smaller and have their own daily budget", () => {
  const idea = runSetup("SQZ", surging(8e6), RECIPE);
  assert.ok(idea);
  const p = { ...idea, id: "x", runId: "r" };
  const ledger = new Ledger(":memory:");
  try {
    const state = deskState(ledger, DESK, idea.basedOn);
    const normal = rule(p, state, { ...DESK, risk: { ...DESK.risk, minPrice: 2, minAvgVolume: 500_000 } });
    const moon = ruleMoonshot(p, state, DESK);
    assert.ok(moon.approved, moon.vetoes.join("; "));
    assert.ok(moon.shares > 0 && moon.shares < normal.shares);
    // The normal budget spent doesn't stop a moonshot; its own does.
    assert.ok(ruleMoonshot(p, { ...state, alertsToday: 3 }, DESK).approved);
    assert.match(ruleMoonshot(p, { ...state, moonshotsToday: 1 }, DESK).vetoes.join(), /daily budget of 1/);
  } finally {
    ledger.close();
  }
});

test("the morning scan alerts a moonshot in its own bucket, outside the money gate", async () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-"));
  const ledger = new Ledger(":memory:");
  try {
    const flat = series(60, () => 40);
    const data = new Map([
      ["FLAT", flat],
      ["SQZ", surging(8e6)],
    ]);
    const result = await morningScan({
      ledger,
      config: DESK,
      recipes: [],
      provider: fakeProvider(data),
      alertsDir: dir,
      now: new Date("2024-03-27T12:00:00Z"),
      moonshot: { recipe: RECIPE, symbols: ["SQZ"], notes: [["SQZ", "9.0 days to cover"]] },
    });
    assert.equal(result.moonshotIdeas, 1);
    assert.equal(result.alerts.length, 1);
    const alert = result.alerts[0];
    assert.ok(alert);
    assert.equal(bucketOf(alert.proposalId), "moonshot");
    assert.match(alert.text, /^MOONSHOT \(paper\) from Mo\nHIGH RISK/);
    assert.match(alert.text, /WHY: 9\.0 days to cover; /);
    assert.match(alert.text, /Moonshots never count toward the money gate/);
    const tickets = ledger.tickets();
    assert.equal(gateScore(tickets, DESK).working, 0);
    assert.equal(bucketRecord(tickets, "moonshot").working, 1);
  } finally {
    ledger.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the dashboard shows the records outside the gate and Mo's list", () => {
  const html = bucketsSection([], {
    at: "2026-12-14T13:08:00.000Z",
    shortDate: "2026-11-30",
    candidates: rankCandidates(parseBuzz(BUZZ), parseShortInterest(FINRA), MOON),
    errors: [],
  });
  assert.match(html, /Outside the money gate/);
  assert.match(html, /Intraday ideas/);
  assert.match(html, /Moonshots \(high risk\)/);
  assert.match(html, /<td class="sym">MEME<\/td>/);
  assert.match(html, /short-interest file of 2026-11-30/);
  assert.match(bucketsSection([], null), /No moonshot list yet/);
});

test("a moonshot that moves with one of today's open alerts is turned down", async () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-"));
  const ledger = new Ledger(":memory:");
  try {
    const twin = surging(2e6);
    const session = (twin.at(-1) as Bar).date;
    // An earlier alert today, on a stock that moves just like SQZ.
    const p = {
      id: `${session}:TWIN:core@x`,
      runId: "earlier",
      recipeId: "core@x",
      agent: "rico",
      symbol: "TWIN",
      side: "long" as const,
      basedOn: session,
      entryLow: 80,
      entryHigh: 80.5,
      stop: 79,
      target1: 83,
      target2: 84,
      atr: 1,
      lastClose: 79.5,
      avgVolume: 2e6,
      score: 1,
      why: "earlier today",
    };
    ledger.addProposal(p, 10, "alerted");
    ledger.addAlert({
      id: `alert:${p.id}`,
      proposalId: p.id,
      shares: 10,
      riskDollars: 15,
      outBy: "13:45",
      text: "",
      createdAt: new Date().toISOString(),
    });
    const result = await morningScan({
      ledger,
      config: DESK,
      recipes: [],
      provider: fakeProvider(
        new Map([
          ["FLAT", series(60, () => 40)],
          ["SQZ", surging(8e6)],
          ["TWIN", twin],
        ]),
      ),
      alertsDir: dir,
      now: new Date("2024-03-27T12:00:00Z"),
      moonshot: { recipe: RECIPE, symbols: ["SQZ"] },
    });
    assert.equal(result.moonshotIdeas, 1);
    assert.equal(result.alerts.length, 0);
    assert.match(result.vetoed[0]?.reasons.join() ?? "", /moves with open TWIN long/);
    // A moonshot turn-down also says what would flip it.
    assert.ok(result.vetoed[0]?.flips?.some((f) => /no open trade it moves closely with/.test(f)));
  } finally {
    ledger.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
