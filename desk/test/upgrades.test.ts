import assert from "node:assert/strict";
import { test } from "node:test";
import { Ledger, type MyFill } from "../src/core/db.ts";
import type { Alert, Bar, Proposal } from "../src/core/types.ts";
import { alpacaPreMarket, type LiveQuote } from "../src/data/alpaca.ts";
import { ECON_CALENDAR, econCoverageNote, econDay, econLine } from "../src/data/econ.ts";
import { edgesOf, freshNewsCount, overviewOf, SECTOR_ETFS, sectorBoard } from "../src/flow/edges.ts";
import { OPEN_CHECK, openCheckText, openingCheck, openVerdict } from "../src/flow/openCheck.ts";
import { deskState } from "../src/flow/state.ts";
import { pickTop, saveTopPick } from "../src/flow/topPick.ts";
import { washSaleHit, washSaleLine } from "../src/flow/washSale.ts";
import { freshState } from "../src/lab/backtest.ts";
import { rule } from "../src/risk/riskDesk.ts";
import { CONFIG, series } from "./helpers.ts";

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
  basedOn: "2027-01-12",
  entryLow: 99,
  entryHigh: 100,
  stop: 95,
  target1: 110,
  target2: 120,
  score: 1,
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

// --- 2. Economic calendar guard ---

test("the econ calendar knows the 2027 Fed, CPI and jobs days, and quiet days are null", () => {
  assert.equal(ECON_CALENDAR.fomc.length, 8);
  assert.equal(ECON_CALENDAR.cpi.length, 12);
  assert.equal(ECON_CALENDAR.jobs.length, 12);
  const cpi = econDay("2027-01-13", {});
  assert.deepEqual(cpi?.events, ["cpi"]);
  assert.equal(cpi?.action, "halve");
  assert.match(econLine(cpi as NonNullable<typeof cpi>), /half/);
  assert.equal(econDay("2027-01-14", {}), null);
  assert.equal(econDay("2027-01-13", { econGuard: { cpi: "off" } }), null);
  const skip = econDay("2027-01-27", { econGuard: { fomc: "skip" } });
  assert.equal(skip?.action, "skip");
  assert.match(econLine(skip as NonNullable<typeof skip>), /no new day trades/);
});

test("the econ calendar warns 45 days before it runs out", () => {
  assert.equal(econCoverageNote("2027-06-01"), null);
  assert.match(econCoverageNote("2027-11-20") ?? "", /ends on 2027-12/);
  assert.match(econCoverageNote("2028-01-05") ?? "", /ended/);
});

test("the Risk Desk halves size on a halve day and turns down day trades on a skip day", () => {
  const state = freshState(CONFIG);
  const full = rule(P, state, CONFIG, 1);
  const half = rule(P, { ...state, econ: { action: "halve", label: "CPI" } }, CONFIG, 1);
  assert.ok(full.shares > 1);
  assert.equal(half.shares, Math.floor(full.shares * 0.5));
  const skip = rule(P, { ...state, econ: { action: "skip", label: "Fed decision" } }, CONFIG, 1);
  assert.equal(skip.approved, false);
  assert.ok(skip.vetoes.some((v) => /Fed decision today/.test(v)));
  const swing = rule(P, { ...state, econ: { action: "skip", label: "Fed decision" } }, CONFIG, 5);
  assert.ok(!swing.vetoes.some((v) => /Fed decision/.test(v)), "a swing trade isn't a day trade");
});

test("the event-day guard halves the session the plans trade in, not the bar they came from", () => {
  const ledger = new Ledger(":memory:");
  const now = new Date("2027-01-13T12:00:00Z");
  // Planned from Tuesday's close, traded on CPI Wednesday: half size on the CPI day itself.
  assert.equal(deskState(ledger, CONFIG, "2027-01-12", now).econ?.action, "halve");
  assert.match(deskState(ledger, CONFIG, "2027-01-12", now).econ?.label ?? "", /CPI/);
  // Planned from Wednesday's close: Thursday is a normal day.
  assert.equal(deskState(ledger, CONFIG, "2027-01-13", now).econ, null);
  // Jobs Friday, planned from Thursday's close; and the Fed decision day.
  assert.match(deskState(ledger, CONFIG, "2027-01-07", now).econ?.label ?? "", /jobs/);
  assert.match(deskState(ledger, CONFIG, "2027-01-26", now).econ?.label ?? "", /Fed/);
  // The morning list's "CPI today" line uses today; the Risk Desk now agrees with it.
  assert.equal(
    econDay("2027-01-13", CONFIG)?.label,
    deskState(ledger, CONFIG, "2027-01-12", now).econ?.label,
  );
});

// --- 1 and 3. Float, news, volume and sector edges ---

const rising = (n: number, step: number) => series(n, (i) => 100 + i * step);

test("the sector board ranks the ETFs and calls a strong day", () => {
  const bars = new Map<string, Bar[]>(SECTOR_ETFS.map((etf, k) => [etf, rising(40, k === 0 ? 1 : 0.1)]));
  const board = sectorBoard(bars, rising(40, 0.5));
  assert.ok(board);
  assert.equal(board.ranked[0]?.[0], SECTOR_ETFS[0]);
  assert.equal(board.strong, true);
  const weak = sectorBoard(bars, rising(40, -0.5));
  assert.equal(weak?.strong, false, "SPY under its average is no strong day");
  assert.equal(sectorBoard(new Map(), null), null);
});

test("edges add a boost for small float, fresh news, heavy volume and a leading sector", () => {
  const bars = new Map<string, Bar[]>(SECTOR_ETFS.map((etf) => [etf, rising(40, etf === "XLK" ? 2 : 0.1)]));
  const board = sectorBoard(bars, rising(40, 0.5));
  const e = edgesOf(
    {
      side: "long",
      volume: 3e6,
      avgVolume: 1e6,
      overview: { floatShares: 20e6, sector: "TECHNOLOGY", fetchedOn: "2027-01-12" },
      freshNews: 2,
    },
    board,
  );
  assert.equal(e.why.length, 4, e.why.join("; "));
  assert.equal(e.boost, 2);
  const none = edgesOf({ side: "short", volume: 1e6, avgVolume: 1e6, overview: null, freshNews: 0 }, board);
  assert.deepEqual(none, { boost: 0, why: [] });
});

test("the top pick weighs the edge boost", () => {
  const a = (id: string): Alert => ({
    id: `a-${id}`,
    proposalId: id,
    shares: 1,
    riskDollars: 1,
    outBy: "13:45",
    text: "",
    createdAt: "",
  });
  const props = new Map([
    ["p1", { ...P, id: "p1" }],
    ["p2", { ...P, id: "p2", symbol: "XYZ" }],
  ]);
  const score = (p: Proposal) => (p.id === "p1" ? 7 : 6.8);
  assert.equal(pickTop([a("p1"), a("p2")], (id) => props.get(id) ?? null, score)?.proposalId, "p1");
  const boosted = pickTop(
    [a("p1"), a("p2")],
    (id) => props.get(id) ?? null,
    score,
    (p) => (p.id === "p2" ? 0.5 : 0),
  );
  assert.equal(boosted?.proposalId, "p2");
});

test("the company overview is fetched once and cached; a rate-limit answer isn't cached", async () => {
  const ledger = new Ledger(":memory:");
  let calls = 0;
  const get = async (url: string) => {
    calls++;
    assert.match(url, /function=OVERVIEW/);
    return json({ Symbol: "ABC", SharesFloat: "21000000", Sector: "TECHNOLOGY" });
  };
  const o = await overviewOf(ledger, "ABC", "2027-01-12", "k", get);
  assert.equal(o?.floatShares, 21e6);
  await overviewOf(ledger, "ABC", "2027-01-20", "k", get);
  assert.equal(calls, 1, "served from the cache");
  const limited = await overviewOf(ledger, "XYZ", "2027-01-12", "k", async () => json({ Note: "slow down" }));
  assert.equal(limited, null);
  assert.equal(await overviewOf(ledger, "NEW", "2027-01-12", undefined, get), null, "no key, no call");
  ledger.close();
});

test("fresh news counts headlines and treats a failure as none", async () => {
  const now = new Date("2027-01-12T14:00:00Z");
  const n = await freshNewsCount("ABC", now, async (url) => {
    assert.match(url, /v1beta1\/news/);
    return json({ news: [{}, {}] });
  });
  assert.equal(n, 2);
  assert.equal(await freshNewsCount("ABC", now, async () => json({}, 500)), 0);
});

// --- 4. Wash-sale warning ---

const fill = (entry: number, exit: number | null, at: string): MyFill => ({
  alertId: "a",
  entry,
  exit,
  createdAt: at,
  updatedAt: at,
});

test("a loss you logged in the last 30 days flags a new buy; gains and old losses don't", () => {
  const now = new Date("2027-02-01T15:00:00Z");
  const hit = washSaleHit(
    "ABC",
    [{ fill: fill(100, 95, "2027-01-20T18:00:00Z"), symbol: "ABC", side: "long" }],
    now,
  );
  assert.deepEqual(hit, { symbol: "ABC", soldOn: "2027-01-20", lossPerShare: 5 });
  assert.match(washSaleLine(hit as NonNullable<typeof hit>), /sold ABC at a loss on 2027-01-20/);
  const facts = [
    { fill: fill(100, 105, "2027-01-20T18:00:00Z"), symbol: "ABC", side: "long" as const },
    { fill: fill(100, 95, "2026-12-01T18:00:00Z"), symbol: "ABC", side: "long" as const },
    { fill: fill(100, null, "2027-01-30T18:00:00Z"), symbol: "ABC", side: "long" as const },
    { fill: fill(100, 95, "2027-01-30T18:00:00Z"), symbol: "XYZ", side: "long" as const },
    { fill: fill(100, 95, "2027-01-30T18:00:00Z"), symbol: "ABC", side: "short" as const },
  ];
  assert.equal(washSaleHit("ABC", facts, now), null);
  const shortLoss = { fill: fill(100, 104, "2027-01-30T18:00:00Z"), symbol: "ABC", side: "short" as const };
  assert.equal(washSaleHit("ABC", [shortLoss], now)?.lossPerShare, 4);
});

// --- 5. Opening check ---

const quote = (last: number, volume = 2e5, vwap?: number): LiveQuote => ({
  symbol: "ABC",
  today: { date: "2027-01-12", open: last, high: last, low: last, close: last, volume },
  last,
  at: "2027-01-12T14:10:00Z",
  ...(vwap === undefined ? {} : { vwap }),
});

test("the opening check says still good, skip, or no read", () => {
  const good = openVerdict({ p: P, pre: quote(100.5, 2e5, 100.2), avgVolume: 1e6, spyPct: 0.3 });
  assert.equal(good.verdict, "still good");
  assert.ok(good.reasons.some((r) => /above pre-market VWAP/.test(r)));
  assert.ok(good.reasons.some((r) => /20\.0% of a normal day/.test(r)));
  assert.equal(openVerdict({ p: P, pre: quote(94), avgVolume: null, spyPct: null }).verdict, "skip");
  const chase = openVerdict({ p: P, pre: quote(106), avgVolume: null, spyPct: null });
  assert.equal(chase.verdict, "skip");
  assert.match(chase.reasons[0] ?? "", /chasing/);
  const spy = openVerdict({ p: P, pre: quote(100), avgVolume: null, spyPct: -1.4 });
  assert.equal(spy.verdict, "skip");
  const short = { ...P, side: "short" as const, stop: 105, target1: 90 };
  assert.equal(
    openVerdict({ p: short, pre: quote(99), avgVolume: null, spyPct: -1.4 }).verdict,
    "still good",
  );
  assert.equal(openVerdict({ p: P, pre: null, avgVolume: null, spyPct: null }).verdict, "no read");
  assert.match(openCheckText("ABC", "long", good, "7:10 AM MT"), /still good[\s\S]*7:10 AM MT/);
});

test("the opening check runs once, in its window, only when there is a top pick", async () => {
  const ledger = new Ledger(":memory:");
  ledger.addProposal(P, 10, "alerted");
  const sent: string[] = [];
  const deps = {
    preMarket: async () =>
      new Map([
        ["ABC", quote(100.4, 1e5, 100.1)],
        ["SPY", { ...quote(501), symbol: "SPY" }],
      ]),
    dailyBars: async (s: string) => series(30, () => (s === "SPY" ? 500 : 100), "2026-11-20"),
    send: async (t: string) => {
      sent.push(t);
    },
  };
  // 9:20 AM New York on a winter day is 14:20 UTC.
  const inWindow = new Date("2027-01-12T14:20:00Z");
  assert.equal(await openingCheck(ledger, deps, inWindow), null, "no top pick yet");
  saveTopPick(ledger, "2027-01-12", "p1");
  assert.equal(await openingCheck(ledger, deps, new Date("2027-01-12T14:00:00Z")), null, "too early");
  assert.equal(await openingCheck(ledger, deps, inWindow), "opening check sent: still good");
  assert.equal(sent.length, 1);
  assert.match(sent[0] ?? "", /ABC still good/);
  assert.match(sent[0] ?? "", /SPY \+0\.2% pre-market/);
  assert.equal(await openingCheck(ledger, deps, new Date("2027-01-12T14:25:00Z")), null, "once a day");
  assert.equal(
    await openingCheck(ledger, deps, new Date("2027-01-12T14:31:00Z")),
    null,
    "sent: nothing more",
  );
  assert.ok(OPEN_CHECK.to < 9 * 60 + 30);
  ledger.close();
});

test("an opening check that no run reached in its window says so once in the run log", async () => {
  const ledger = new Ledger(":memory:");
  ledger.addProposal(P, 10, "alerted");
  const sent: string[] = [];
  const deps = {
    preMarket: async () => new Map<string, never>(),
    dailyBars: async () => [],
    send: async (t: string) => {
      sent.push(t);
    },
  };
  saveTopPick(ledger, "2027-01-12", "p1");
  // 9:31 AM New York: the first run of the day came after the window.
  const late = await openingCheck(ledger, deps, new Date("2027-01-12T14:31:00Z"));
  assert.equal(
    late,
    "opening check missed: this run came at 9:31 AM New York, after the 9:15 to 9:29 AM window",
  );
  assert.equal(await openingCheck(ledger, deps, new Date("2027-01-12T14:46:00Z")), null, "said once");
  assert.equal(await openingCheck(ledger, deps, new Date("2027-01-12T14:20:00Z")), null, "never sent late");
  assert.equal(sent.length, 0, "nothing goes to the phone after the open");
  ledger.close();
});

test("the opening check is marked sent only once a send went: a failed one is tried again", async () => {
  const ledger = new Ledger(":memory:");
  ledger.addProposal(P, 10, "alerted");
  saveTopPick(ledger, "2027-01-12", "p1");
  let down = true;
  const sent: string[] = [];
  const deps = {
    preMarket: async () => new Map([["ABC", quote(100.4, 1e5, 100.1)]]),
    dailyBars: async () => series(30, () => 100, "2026-11-20"),
    send: async (t: string) => {
      if (down) throw new Error("Telegram is down");
      sent.push(t);
    },
  };
  await assert.rejects(openingCheck(ledger, deps, new Date("2027-01-12T14:16:00Z")), /down/);
  assert.equal(ledger.getState("opencheck:2027-01-12"), null, "not marked sent");
  down = false;
  assert.equal(
    await openingCheck(ledger, deps, new Date("2027-01-12T14:20:00Z")),
    "opening check sent: still good",
  );
  assert.equal(sent.length, 1);
  // A data blip before the send leaves it unmarked too.
  const ledger2 = new Ledger(":memory:");
  ledger2.addProposal(P, 10, "alerted");
  saveTopPick(ledger2, "2027-01-12", "p1");
  const blip = {
    ...deps,
    preMarket: async (): Promise<Map<string, LiveQuote>> => {
      throw new Error("Alpaca blip");
    },
  };
  await assert.rejects(openingCheck(ledger2, blip, new Date("2027-01-12T14:16:00Z")), /blip/);
  assert.equal(ledger2.getState("opencheck:2027-01-12"), null);
  ledger.close();
  ledger2.close();
});

test("pre-market quotes carry a VWAP from the 5-minute bars", async () => {
  const get = async () =>
    json({
      bars: {
        ABC: [
          { t: "2027-01-12T09:00:00Z", o: 10, h: 10, l: 10, c: 10, v: 100, vw: 10 },
          { t: "2027-01-12T09:05:00Z", o: 12, h: 12, l: 12, c: 12, v: 300, vw: 12 },
        ],
      },
    });
  const out = await alpacaPreMarket(
    { keyId: "k", secret: "s" },
    ["ABC"],
    "2027-01-12",
    get as never,
    new Date("2027-01-12T14:20:00Z"),
  );
  assert.equal(out.get("ABC")?.vwap, 11.5);
});
