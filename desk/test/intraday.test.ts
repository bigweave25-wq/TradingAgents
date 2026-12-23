import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { bucketOf, INTRADAY_SUFFIX } from "../src/core/buckets.ts";
import { nextTradingDay, zonedInstant } from "../src/core/calendar.ts";
import { Ledger } from "../src/core/db.ts";
import type { Bar, DeskConfig, Proposal } from "../src/core/types.ts";
import {
  alpacaPreMarket,
  alpacaSnapshots,
  type LiveQuote,
  type MinuteBarsProvider,
} from "../src/data/alpaca.ts";
import { DataError } from "../src/data/provider.ts";
import { bucketRecord, gateScore } from "../src/exec/engine.ts";
import { PaperAdapter } from "../src/exec/paper.ts";
import { buildTicket } from "../src/exec/ticket.ts";
import { morningDelivery } from "../src/flow/digest.ts";
import { intradayScan } from "../src/flow/intraday.ts";
import { closedToday, withClosedToday } from "../src/flow/today.ts";
import { updateGate } from "../src/lab/moodGate.ts";
import { moodOn } from "../src/risk/mood.ts";
import { deskStop, rule } from "../src/risk/riskDesk.ts";
import { CONFIG, fakeProvider, recipe, series } from "./helpers.ts";

const LONG = recipe("long");
const DESK: DeskConfig = {
  ...CONFIG,
  watchlist: ["PULL"],
  intraday: { startAfterOpenMinutes: 15, stopBeforeOutByMinutes: 60 },
};

// A stock that climbed, then pulled back 3 points: too far from its high for yesterday's plan.
const BARS = series(80, (i) => (i < 76 ? 50 + 0.5 * i : 84.5));
const SESSION = (BARS.at(-1) as Bar).date;
const TODAY = nextTradingDay(SESSION);
const at = (hhmm: string) => zonedInstant(TODAY, hhmm, "America/New_York");

/** Today so far: it is back up near its high, with the last trade at `last`. */
function quote(now: Date, last = 88.8): Map<string, LiveQuote> {
  return new Map([
    [
      "PULL",
      {
        symbol: "PULL",
        today: { date: TODAY, open: 85, high: 89, low: 84.8, close: last, volume: 2e6 },
        last,
        at: new Date(now.getTime() - 60_000).toISOString(),
      },
    ],
  ]);
}

const run = (ledger: Ledger, now: Date, config = DESK) =>
  intradayScan({
    ledger,
    config,
    recipes: [LONG],
    provider: fakeProvider(new Map([["PULL", BARS]])),
    live: async () => quote(now),
    now,
  });

test("the intraday scan alerts on a new idea once, then counts it as a repeat", async () => {
  const ledger = new Ledger(":memory:");
  try {
    const first = await run(ledger, at("11:00"));
    assert.equal(first.skipped, null);
    assert.equal(first.alerts.length, 1);
    const alert = first.alerts[0];
    assert.ok(alert);
    assert.ok(alert.proposalId.endsWith(INTRADAY_SUFFIX));
    assert.equal(bucketOf(alert.proposalId), "intraday");
    assert.match(alert.text, /^INTRADAY IDEA \(paper\) from Rico/);
    assert.match(alert.text, /Spotted during the session at 9:00 AM MT/);
    assert.match(alert.text, /For today only/);
    // The IBKR bridge trades morning plans only: nothing places an intraday idea.
    assert.match(alert.text, /Paper only: nothing is ordered\./);
    const p = ledger.proposal(alert.proposalId);
    assert.ok(p);
    assert.equal(p.basedOn, SESSION);
    // The entry is past today's high so far: a breakout from here, never a chase.
    assert.ok(p.entryLow > 89);

    const again = await run(ledger, at("11:15"));
    assert.equal(again.alerts.length, 0);
    assert.equal(again.repeats, 1);

    // Its paper ticket is kept out of the money gate, in its own record.
    const tickets = ledger.tickets();
    assert.equal(tickets.length, 1);
    assert.equal(gateScore(tickets, DESK).working, 0);
    assert.equal(bucketRecord(tickets, "intraday").working, 1);
  } finally {
    ledger.close();
  }
});

test("an intraday scan with no market data on a trading day is an outage, and the run ends red", async () => {
  const ledger = new Ledger(":memory:");
  try {
    const none = await intradayScan({
      ledger,
      config: DESK,
      recipes: [LONG],
      provider: fakeProvider(new Map()),
      live: async () => quote(at("11:00")),
      now: at("11:00"),
    });
    assert.equal(none.skipped, "no market data");
    assert.equal(none.outage, true);
    const noLive = await intradayScan({
      ledger,
      config: DESK,
      recipes: [LONG],
      provider: fakeProvider(new Map([["PULL", BARS]])),
      live: async () => {
        throw new DataError("Alpaca unreachable");
      },
      now: at("11:00"),
    });
    assert.equal(noLive.outage, true);
    // A quiet skip is not an outage.
    assert.equal((await run(ledger, new Date("2024-04-27T15:00:00Z"))).outage, undefined);
    const cli = readFileSync(new URL("../src/cli.ts", import.meta.url), "utf8");
    const intraday = cli.slice(cli.indexOf("async function intraday("));
    assert.match(
      intraday.slice(0, intraday.indexOf("\n}\n")),
      /if \(result\.outage\) \{[\s\S]{0,300}?process\.exitCode = 1/,
    );
    const side = cli.slice(cli.indexOf("async function sideReport("));
    assert.match(
      side.slice(0, side.indexOf("\n}\n")),
      /if \(!result\.day\) \{[\s\S]{0,300}?process\.exitCode = 1/,
    );
  } finally {
    ledger.close();
  }
});

test("the intraday scan only runs in its window, on trading days, and when switched on", async () => {
  const ledger = new Ledger(":memory:");
  try {
    assert.match(
      (await run(ledger, at("09:40"))).skipped ?? "",
      /outside the intraday window \(07:45 to 12:45 MT\)/,
    );
    assert.match((await run(ledger, at("15:00"))).skipped ?? "", /outside the intraday window/);
    const saturday = new Date("2024-04-27T15:00:00Z");
    assert.equal((await run(ledger, saturday)).skipped, "the market is closed today");
    const { intraday: _off, ...noIntraday } = DESK;
    assert.match((await run(ledger, at("11:00"), noIntraday)).skipped ?? "", /off/);
    assert.equal(ledger.proposals().length, 0);
  } finally {
    ledger.close();
  }
});

test("a stale quote makes no idea", async () => {
  const ledger = new Ledger(":memory:");
  try {
    const now = at("11:00");
    const stale = await intradayScan({
      ledger,
      config: DESK,
      recipes: [LONG],
      provider: fakeProvider(new Map([["PULL", BARS]])),
      live: async () => {
        const q = quote(now);
        const pull = q.get("PULL") as LiveQuote;
        q.set("PULL", { ...pull, at: new Date(now.getTime() - 45 * 60_000).toISOString() });
        return q;
      },
      now,
    });
    assert.equal(stale.alerts.length, 0);
    assert.match(stale.dataErrors.join(" "), /too old/);
    assert.equal(ledger.proposals().length, 0);
  } finally {
    ledger.close();
  }
});

test("an intraday ticket ignores the minutes before its alert, and waits without minute bars", async () => {
  const proposal: Proposal = {
    id: `2024-04-19:PULL:${LONG.id}${INTRADAY_SUFFIX}`,
    runId: "r",
    recipeId: `${LONG.id}${INTRADAY_SUFFIX}`,
    agent: "rico",
    symbol: "PULL",
    side: "long",
    basedOn: "2024-04-19",
    entryLow: 90,
    entryHigh: 90.2,
    stop: 89,
    target1: 92.4,
    target2: 93.4,
    atr: 1,
    lastClose: 88.8,
    avgVolume: 2e6,
    score: 1,
    why: "",
  };
  const createdAt = "2024-04-22T15:00:00.000Z"; // 11:00 New York
  const ticket = { ...buildTicket(proposal, 10, CONFIG, createdAt), createdAt };
  const minute = (t: string, o: number, h: number, l: number, c: number) => ({
    t,
    open: o,
    high: h,
    low: l,
    close: c,
  });
  const minutes: MinuteBarsProvider = {
    name: "fake",
    async minuteBars() {
      return [
        // Before the alert: through the entry and the target. Too early to count.
        minute("2024-04-22T14:00:00Z", 89, 93, 89, 92),
        // After it: never back up to the entry.
        minute("2024-04-22T15:01:00Z", 88.5, 88.9, 88.2, 88.4),
        minute("2024-04-22T16:00:00Z", 88.4, 88.6, 88, 88.1),
      ];
    },
  };
  const adapter = new PaperAdapter(CONFIG.costs, minutes, CONFIG.timezone);
  const day: Bar = { date: "2024-04-22", open: 89, high: 93, low: 88, close: 88.1, volume: 3e6 };
  const result = await adapter.settle(ticket, [day]);
  assert.ok(result);
  assert.equal(result.basis, "minute");
  assert.equal(result.status, "no_fill");

  // No minute bars: it waits, as the idea does, instead of a daily-bar grade that holds the 10:00 low.
  const stopDay: Bar = { date: "2024-04-22", open: 89, high: 91, low: 88.5, close: 90.5, volume: 3e6 };
  const none: MinuteBarsProvider = { name: "fake", minuteBars: async () => [] };
  const failing: MinuteBarsProvider = {
    name: "fake",
    minuteBars: async () => {
      throw new Error("Alpaca unreachable");
    },
  };
  for (const m of [none, failing, null]) {
    const waiting = new PaperAdapter(CONFIG.costs, m, CONFIG.timezone);
    assert.equal(await waiting.settle(ticket, [stopDay]), null);
    assert.match(waiting.lastFallback ?? "", /waits for minute bars/);
  }
  // A morning plan still falls back to the daily bar.
  const morning = buildTicket({ ...proposal, id: "2024-04-19:PULL:x", recipeId: "x" }, 10, CONFIG, createdAt);
  assert.equal(
    (await new PaperAdapter(CONFIG.costs, none, CONFIG.timezone).settle(morning, [stopDay]))?.basis,
    "daily",
  );
});

test("Alpaca snapshots become today's bar so far, from the free IEX feed", async () => {
  const asked: string[] = [];
  const get = async (url: string) => {
    asked.push(url);
    return new Response(
      JSON.stringify({
        PULL: {
          latestTrade: { t: "2024-04-22T15:00:00Z", p: 89.4 },
          dailyBar: { t: "2024-04-22T04:00:00Z", o: 85, h: 89, l: 84.8, c: 88.8, v: 2e6 },
        },
        NONE: null,
      }),
    );
  };
  const quotes = await alpacaSnapshots({ keyId: "k", secret: "s" }, ["PULL", "NONE"], get);
  assert.match(asked[0] ?? "", /\/v2\/stocks\/snapshots\?symbols=PULL%2CNONE&feed=iex$/);
  assert.deepEqual(quotes.get("PULL")?.today, {
    date: "2024-04-22",
    open: 85,
    high: 89.4,
    low: 84.8,
    close: 89.4,
    volume: 2e6,
  });
  assert.equal(quotes.has("NONE"), false);
});

test("pre-market runs label their ideas, plan them for the session, and the session counts them as repeats", async () => {
  const ledger = new Ledger(":memory:");
  const PRE: DeskConfig = {
    ...DESK,
    intraday: { preMarketStart: "06:00", startAfterOpenMinutes: 15, stopBeforeOutByMinutes: 30 },
  };
  const phases: string[] = [];
  const scan = (now: Date) =>
    intradayScan({
      ledger,
      config: PRE,
      recipes: [LONG],
      provider: fakeProvider(new Map([["PULL", BARS]])),
      live: async (_symbols, phase) => {
        phases.push(phase);
        return quote(now);
      },
      now,
    });
  try {
    // 7:59 AM New York is 5:59 AM MT: too early.
    assert.match((await scan(at("07:59"))).skipped ?? "", /pre-market from 06:00, then 07:45 to 13:15 MT/);
    const pre = await scan(at("08:15"));
    assert.equal(pre.skipped, null);
    assert.equal(pre.alerts.length, 1);
    const alert = pre.alerts[0];
    assert.ok(alert);
    assert.match(alert.text, /^PRE-MARKET IDEA \(paper\) from Rico/);
    assert.match(alert.text, /Spotted before the open at 6:15 AM MT, on thin pre-market prices/);
    assert.match(alert.text, /For today's regular session only/);
    assert.equal(bucketOf(alert.proposalId), "intraday");
    // Between the bell and 15 minutes after it: no scan.
    assert.match((await scan(at("09:35"))).skipped ?? "", /outside the intraday window/);
    const later = await scan(at("10:00"));
    assert.equal(later.alerts.length, 0);
    assert.equal(later.repeats, 1);
    assert.deepEqual(phases, ["pre-market", "session"]);
  } finally {
    ledger.close();
  }
});

test("Alpaca pre-market bars roll into one bar for today so far", async () => {
  const asked: string[] = [];
  const bar = (t: string, o: number, h: number, l: number, c: number, v: number) => ({ t, o, h, l, c, v });
  const pages = [
    {
      bars: { PULL: [bar("2024-04-22T12:00:00Z", 85, 86, 84.9, 85.8, 1000)] },
      next_page_token: "p2",
    },
    {
      bars: { PULL: [bar("2024-04-22T12:10:00Z", 85.8, 87.2, 85.5, 87, 2500)], NONE: null },
      next_page_token: null,
    },
  ];
  const get = async (url: string) => {
    asked.push(url);
    return new Response(JSON.stringify(pages[asked.length - 1]));
  };
  const quotes = await alpacaPreMarket(
    { keyId: "k", secret: "s" },
    ["PULL", "NONE"],
    "2024-04-22",
    get,
    new Date("2024-04-22T12:30:00Z"),
  );
  assert.match(
    asked[0] ?? "",
    /\/v2\/stocks\/bars\?symbols=PULL%2CNONE&timeframe=5Min&start=2024-04-22T08%3A00/,
  );
  // Delayed SIP first: the free plan allows it once it is 16 minutes old.
  assert.match(asked[0] ?? "", /end=2024-04-22T12%3A14%3A00.*feed=sip/);
  assert.match(asked[1] ?? "", /page_token=p2/);
  assert.deepEqual(quotes.get("PULL")?.today, {
    date: "2024-04-22",
    open: 85,
    high: 87.2,
    low: 84.9,
    close: 87,
    volume: 3500,
  });
  assert.equal(quotes.get("PULL")?.at, "2024-04-22T12:10:00Z");
  assert.equal(quotes.has("NONE"), false);
});

test("pre-market bars fall back to IEX when the plan refuses delayed SIP", async () => {
  const asked: string[] = [];
  const get = async (url: string) => {
    asked.push(url);
    if (url.includes("feed=sip")) return new Response("{}", { status: 403 });
    return new Response(
      JSON.stringify({
        bars: { PULL: [{ t: "2024-04-22T12:20:00Z", o: 86, h: 86.5, l: 85.9, c: 86.2, v: 900 }] },
      }),
    );
  };
  const quotes = await alpacaPreMarket(
    { keyId: "k", secret: "s" },
    ["PULL"],
    "2024-04-22",
    get,
    new Date("2024-04-22T12:30:00Z"),
  );
  assert.equal(asked.length, 2);
  assert.match(asked[1] ?? "", /feed=iex/);
  assert.doesNotMatch(asked[1] ?? "", /end=/);
  assert.equal(quotes.get("PULL")?.last, 86.2);
});

test("ideas before the morning list's time are held, then sent once, with the list first", async () => {
  const ledger = new Ledger(":memory:");
  const QUIET: DeskConfig = {
    ...DESK,
    intraday: {
      preMarketStart: "02:30",
      digestAt: "06:30",
      startAfterOpenMinutes: 15,
      stopBeforeOutByMinutes: 30,
    },
  };
  try {
    const now = at("08:15"); // 6:15 AM MT
    const pre = await intradayScan({
      ledger,
      config: QUIET,
      recipes: [LONG],
      provider: fakeProvider(new Map([["PULL", BARS]])),
      live: async () => quote(now),
      now,
    });
    assert.equal(pre.alerts.length, 1);
    const held = morningDelivery(ledger, QUIET, pre.alerts, now);
    assert.equal(held.hold, true);
    assert.equal(held.alerts.length, 0);

    // 6:38 AM MT: the morning scan's run, with nothing new of its own.
    const due = morningDelivery(ledger, QUIET, [], at("08:38"));
    assert.equal(due.hold, false);
    assert.equal(due.alerts.length, 1);
    assert.match(due.header ?? "", /^MORNING LIST \(paper\), 6:38 AM MT/);
    assert.match(due.header ?? "", /1 idea passed every check/);
    assert.match(due.header ?? "", /1\. BUY PULL \$\d+\.\d\d to \$\d+\.\d\d \(pre-market idea\)/);
    assert.ok(due.key);
    ledger.setState(due.key, "sent");

    // Later runs send their own alerts as they come, plus any that never reached the phone (here the
    // list's alert, since this test sends nothing), until its out-by time.
    const later = morningDelivery(ledger, QUIET, [], at("10:00"));
    assert.equal(later.header, null);
    assert.equal(later.alerts.length, 1);
    const outBy = pre.alerts[0]?.outBy ?? "13:45";
    const past = new Date(zonedInstant(TODAY, outBy, QUIET.timezone).getTime() + 60_000);
    assert.equal(morningDelivery(ledger, QUIET, [], past).alerts.length, 0);
  } finally {
    ledger.close();
  }
});

test("an empty morning list says nothing passed", async () => {
  const ledger = new Ledger(":memory:");
  try {
    const config: DeskConfig = {
      ...DESK,
      intraday: { startAfterOpenMinutes: 15, stopBeforeOutByMinutes: 60, digestAt: "06:00" },
    };
    const due = morningDelivery(ledger, config, [], at("08:10"));
    assert.match(due.header ?? "", /Nothing passed every check/);
    // No morning list on a closed day, and none without the setting.
    assert.equal(morningDelivery(ledger, config, [], new Date("2024-04-27T14:10:00Z")).header, null);
    assert.equal(morningDelivery(ledger, DESK, [], at("08:10")).header, null);
  } finally {
    ledger.close();
  }
});

test("an alert a failed send left behind goes out with the morning list", async () => {
  const ledger = new Ledger(":memory:");
  const config: DeskConfig = {
    ...DESK,
    intraday: { startAfterOpenMinutes: 15, stopBeforeOutByMinutes: 60, digestAt: "06:00" },
  };
  try {
    // 9:00 AM MT, after the list's time: the idea is made, but say Telegram was down for this run.
    const made = await run(ledger, at("11:00"), config);
    assert.equal(made.alerts.length, 1);
    const next = morningDelivery(ledger, config, [], at("11:15"));
    assert.equal(next.alerts.length, 1);
    assert.match(next.header ?? "", /1 idea passed every check/);
  } finally {
    ledger.close();
  }
});

/** One minute of today: its New York start time, then open, high, low and close. */
type Minute = [hhmm: string, open: number, high: number, low: number, close: number];

/** Two morning alerts on other stocks, both filled at the open and stopped out by 10:00 New York. */
function morningLosers(ledger: Ledger): MinuteBarsProvider {
  return morningAlerts(ledger, [
    ["09:30", 50.2, 50.4, 50.0, 50.1],
    ["09:45", 50.1, 50.2, 49.5, 49.6],
    ["10:00", 49.6, 49.7, 48.6, 48.8],
  ]);
}

/**
 * Two morning alerts on other stocks (AAA and BBB: buy 30 between $50 and $50.50, stop $49, targets $51
 * and $54), with both stocks trading through `day`'s minutes.
 */
function morningAlerts(ledger: Ledger, day: readonly Minute[]): MinuteBarsProvider {
  for (const symbol of ["AAA", "BBB"]) {
    const p: Proposal = {
      id: `${SESSION}:${symbol}:${LONG.id}`,
      runId: "morning",
      recipeId: LONG.id,
      agent: "rico",
      symbol,
      side: "long",
      basedOn: SESSION,
      entryLow: 50,
      entryHigh: 50.5,
      stop: 49,
      target1: 51,
      target2: 54,
      atr: 1,
      lastClose: 49.8,
      avgVolume: 2e6,
      score: 1,
      why: "morning plan",
    };
    ledger.addProposal(p, 30, "alerted");
    ledger.addAlert({
      id: `alert:${p.id}`,
      proposalId: p.id,
      shares: 30,
      riskDollars: 45,
      outBy: "13:45",
      text: "",
      createdAt: new Date().toISOString(),
    });
  }
  return {
    name: "fake",
    minuteBars: async () =>
      day.map(([hhmm, open, high, low, close]) => ({ t: at(hhmm).toISOString(), open, high, low, close })),
  };
}

test("morning alerts that hit their stops make the next intraday scan watch-only", async () => {
  // Room for a third open day trade, so only today's results can stop it.
  const roomy: DeskConfig = { ...DESK, risk: { ...DESK.risk, maxOpenDayTrades: 5 } };
  // Before: the intraday run never counted today's losses, so a third trade went out.
  const blind = new Ledger(":memory:");
  try {
    morningLosers(blind);
    const r = await run(blind, at("11:00"), roomy);
    assert.equal(r.alerts.length, 1, "without today's results the scan cannot know");
  } finally {
    blind.close();
  }
  const ledger = new Ledger(":memory:");
  try {
    const minutes = morningLosers(ledger);
    const now = at("11:00");
    const r = await intradayScan({
      ledger,
      config: roomy,
      recipes: [LONG],
      provider: fakeProvider(new Map([["PULL", BARS]])),
      live: async () => quote(now),
      now,
      minutes,
    });
    assert.equal(r.alerts.length, 0);
    assert.match(r.watchOnly ?? "", /2 losing trades today/);
    assert.equal(r.vetoed.length, 1);
    assert.match(r.vetoed[0]?.reasons.join() ?? "", /watch-only/);
    // Nothing is graded early: the evening review still grades each trade once.
    assert.equal(ledger.graded().length, 0);
  } finally {
    ledger.close();
  }
});

test("today's finished trades feed the daily stop and no re-entry after a stop", () => {
  const base = {
    equity: 10_000,
    peakEquity: 10_000,
    pnlToday: 0,
    pnlThisWeek: 0,
    lossesToday: 0,
    alertsToday: 1,
    openTrades: 0,
    symbolsToday: new Set<string>(),
    stoppedToday: new Set<string>(),
    killSwitch: false,
    halted: false,
  };
  const s = withClosedToday(base, [{ proposalId: "x", symbol: "AAA", status: "stop", pnl: -160 }]);
  assert.equal(s.pnlToday, -160);
  assert.equal(s.lossesToday, 1);
  assert.ok(s.stoppedToday.has("AAA"));
  assert.match(deskStop(s, DESK) ?? "", /daily stop/);
  assert.equal(base.stoppedToday.size, 0, "the input state is left alone");
});

test("an intraday idea that moves with one of today's open alerts is turned down", async () => {
  const ledger = new Ledger(":memory:");
  try {
    // A morning alert on a stock that moves just like PULL.
    const p: Proposal = {
      id: `${SESSION}:TWIN:${LONG.id}`,
      runId: "morning",
      recipeId: LONG.id,
      agent: "rico",
      symbol: "TWIN",
      side: "long",
      basedOn: SESSION,
      entryLow: 90,
      entryHigh: 90.5,
      stop: 89,
      target1: 93,
      target2: 94,
      atr: 1,
      lastClose: 89.8,
      avgVolume: 2e6,
      score: 1,
      why: "morning plan",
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
    const now = at("11:00");
    const r = await intradayScan({
      ledger,
      config: DESK,
      recipes: [LONG],
      provider: fakeProvider(
        new Map([
          ["PULL", BARS],
          ["TWIN", BARS],
        ]),
      ),
      live: async () => quote(now),
      now,
    });
    assert.equal(r.alerts.length, 0);
    assert.match(r.vetoed[0]?.reasons.join() ?? "", /moves with open TWIN long/);
    // A turn-down here also says what would flip it, as the morning list's do.
    assert.ok(r.vetoed[0]?.flips?.some((f) => /no open trade it moves closely with/.test(f)));
  } finally {
    ledger.close();
  }
});

test("at most 2 day trades are open at once; a finished one frees its place", async () => {
  const ledger = new Ledger(":memory:");
  try {
    // Two morning alerts on other stocks, both still on.
    morningLosers(ledger);
    const r = await run(ledger, at("11:00"));
    assert.equal(r.alerts.length, 0);
    assert.match(r.vetoed[0]?.reasons.join() ?? "", /2 day trades are already open today \(the limit is 2\)/);
    assert.ok(r.vetoed[0]?.flips?.some((f) => /one of today's 2 open day trades finishing first/.test(f)));
  } finally {
    ledger.close();
  }
  const s = {
    equity: 10_000,
    peakEquity: 10_000,
    pnlToday: 0,
    pnlThisWeek: 0,
    lossesToday: 0,
    alertsToday: 2,
    openTrades: 0,
    symbolsToday: new Set<string>(),
    stoppedToday: new Set<string>(),
    killSwitch: false,
    halted: false,
    openDayTrades: new Set(["a", "b"]),
  };
  const idea: Proposal = {
    id: "x:NEW:r",
    runId: "r",
    recipeId: "r",
    agent: "rico",
    symbol: "NEW",
    side: "long",
    basedOn: "x",
    entryLow: 50,
    entryHigh: 50.5,
    stop: 49,
    target1: 53,
    target2: 54,
    atr: 1,
    lastClose: 49.8,
    avgVolume: 2e6,
    score: 1,
    why: "",
  };
  assert.match(rule(idea, s, DESK).vetoes.join(), /2 day trades are already open/);
  assert.doesNotMatch(rule(idea, s, DESK, 3).vetoes.join(), /day trades/, "a swing idea is not a day trade");
  const freed = withClosedToday(s, [{ proposalId: "a", symbol: "A", status: "target2", pnl: 50 }]);
  assert.doesNotMatch(rule(idea, freed, DESK).vetoes.join(), /day trades/);
  assert.match(
    rule(idea, s, { ...DESK, risk: { ...DESK.risk, maxOpenDayTrades: 1 } }).vetoes.join(),
    /the limit is 1/,
  );
  const desk = JSON.parse(readFileSync(new URL("../config/desk.json", import.meta.url), "utf8"));
  assert.equal(desk.risk.maxOpenDayTrades, 2);
});

test("a trade that hit target 1 and then stopped out on the rest counts as closed, and as a loss", async () => {
  // Filled at the $50.20 open, half sold at target 1 ($51), the rest stopped at $49 by 10:00 New York.
  const day: Minute[] = [
    ["09:30", 50.2, 50.4, 50.0, 50.1],
    ["09:45", 50.1, 51.3, 50.0, 51.2],
    ["10:00", 51.2, 51.2, 48.8, 48.9],
  ];
  const roomy: DeskConfig = { ...DESK, risk: { ...DESK.risk, maxOpenDayTrades: 5 } };
  const ledger = new Ledger(":memory:");
  try {
    const minutes = morningAlerts(ledger, day);
    const now = at("11:00");
    const { closed, skipped } = await closedToday(ledger, roomy, SESSION, TODAY, now, minutes);
    assert.deepEqual(skipped, []);
    assert.equal(closed.length, 2, "both positions are out");
    for (const c of closed) {
      assert.equal(c.status, "target1");
      assert.equal(c.pnl, -6, "15 shares +$0.80, 15 shares -$1.20");
    }
    // Two losing trades: the 2-losses rule makes the next scan watch-only.
    const r = await intradayScan({
      ledger,
      config: roomy,
      recipes: [LONG],
      provider: fakeProvider(new Map([["PULL", BARS]])),
      live: async () => quote(now),
      now,
      minutes,
    });
    assert.equal(r.alerts.length, 0);
    assert.match(r.watchOnly ?? "", /2 losing trades today/);
  } finally {
    ledger.close();
  }
  // Half out at target 1 with the rest still on: not finished, so not counted yet.
  const still = new Ledger(":memory:");
  try {
    const minutes = morningAlerts(still, day.slice(0, 2));
    const { closed } = await closedToday(still, DESK, SESSION, TODAY, at("11:00"), minutes);
    assert.deepEqual(closed, []);
  } finally {
    still.close();
  }
});

test("morning alerts that expired at the open free their day-trade places", async () => {
  // Both open at $52, past the $50.50 top of the range: the entries expired, no position was ever on.
  const ledger = new Ledger(":memory:");
  try {
    const minutes = morningAlerts(ledger, [
      ["09:30", 52, 52.4, 51.8, 52.1],
      ["09:45", 52.1, 52.2, 51.9, 52],
    ]);
    const now = at("11:00");
    const { closed } = await closedToday(ledger, DESK, SESSION, TODAY, now, minutes);
    assert.deepEqual(
      closed.map((c) => [c.status, c.pnl]),
      [
        ["expired", 0],
        ["expired", 0],
      ],
    );
    const r = await intradayScan({
      ledger,
      config: DESK,
      recipes: [LONG],
      provider: fakeProvider(new Map([["PULL", BARS]])),
      live: async () => quote(now),
      now,
      minutes,
    });
    assert.equal(r.alerts.length, 1, "room under the cap of 2 for an intraday idea");
    assert.equal(r.watchOnly, null);
  } finally {
    ledger.close();
  }
});

test("a morning entry not reached yet keeps its day-trade place: its order is still working", async () => {
  // Opened at $49.60, under the range, and has not traded up to $50 yet.
  const ledger = new Ledger(":memory:");
  try {
    const minutes = morningAlerts(ledger, [
      ["09:30", 49.6, 49.8, 49.3, 49.5],
      ["09:45", 49.5, 49.9, 49.4, 49.7],
    ]);
    const now = at("11:00");
    const { closed } = await closedToday(ledger, DESK, SESSION, TODAY, now, minutes);
    assert.deepEqual(closed, []);
    const r = await intradayScan({
      ledger,
      config: DESK,
      recipes: [LONG],
      provider: fakeProvider(new Map([["PULL", BARS]])),
      live: async () => quote(now),
      now,
      minutes,
    });
    assert.equal(r.alerts.length, 0);
    assert.match(r.vetoed[0]?.reasons.join() ?? "", /2 day trades are already open today/);
  } finally {
    ledger.close();
  }
});

test("an expired or unfilled trade frees its place without touching P&L or the loss count", () => {
  const base = {
    equity: 10_000,
    peakEquity: 10_000,
    pnlToday: 0,
    pnlThisWeek: 0,
    lossesToday: 0,
    alertsToday: 2,
    openTrades: 0,
    symbolsToday: new Set<string>(),
    stoppedToday: new Set<string>(),
    killSwitch: false,
    halted: false,
    openDayTrades: new Set(["a", "b"]),
  };
  const s = withClosedToday(base, [
    { proposalId: "a", symbol: "A", status: "expired", pnl: 0 },
    { proposalId: "b", symbol: "B", status: "no_fill", pnl: 0 },
  ]);
  assert.equal(s.openDayTrades?.size, 0);
  assert.equal(s.pnlToday, 0);
  assert.equal(s.lossesToday, 0);
  assert.equal(s.equity, 10_000);
  assert.equal(s.stoppedToday.size, 0);
});

test("a champion the mood gate holds back in today's mood plans nothing during the session", async () => {
  // SPY, two years of it, ending on the same session; the feed hands out a year unless asked for more.
  const spy = series(560, (i) => 300 + 0.2 * i, "2022-04-01").filter((b) => b.date <= SESSION);
  const label = moodOn(spy, SESSION, 50)?.label;
  assert.ok(label, "a mood to hold it back in");
  const inner = fakeProvider(
    new Map([
      ["PULL", BARS],
      ["SPY", spy],
    ]),
  );
  const provider = {
    name: "one-year",
    dailyBars: async (s: string, start?: string, end?: string) => {
      const bars = await inner.dailyBars(s, start, end);
      return start ? bars : bars.slice(-251);
    },
  };
  const config: DeskConfig = { ...DESK, regime: { symbol: "SPY", days: 50 } };
  const go = (ledger: Ledger) =>
    intradayScan({
      ledger,
      config,
      recipes: [LONG],
      provider,
      live: async () => quote(at("11:00")),
      now: at("11:00"),
    });
  const free = new Ledger(":memory:");
  const held = new Ledger(":memory:");
  try {
    assert.equal((await go(free)).alerts.length, 1, "without a hold, it alerts");
    updateGate(held, { [LONG.id]: { [label]: "held back in today's mood: test" } }, "2024-04-01");
    const r = await go(held);
    assert.equal(r.alerts.length, 0, "held back: no alert");
    assert.equal(held.proposals().length, 0, "and nothing planned");
  } finally {
    free.close();
    held.close();
  }
});

test("a benched champion's same-day ideas are logged and graded in shadow, never alerted", async () => {
  const ledger = new Ledger(":memory:");
  try {
    ledger.setState(`benched:${LONG.id}`, "last 20 ideas average below zero");
    const r = await run(ledger, at("11:00"));
    assert.equal(r.alerts.length, 0, "benched: no alert");
    assert.equal(r.tickets.length, 0, "and no paper ticket");
    assert.equal(r.shadow, 1, "but the idea is logged");
    const [p] = ledger.proposals();
    assert.ok(p);
    assert.equal(p.status, "shadow");
    assert.ok(p.id.endsWith(INTRADAY_SUFFIX));
    assert.match(ledger.verdicts(p.id)[0]?.reason ?? "", /benched.*shadow, never alerted/);
    // The next run sees it as a repeat, not a new idea.
    const again = await run(ledger, at("11:15"));
    assert.equal(again.shadow ?? 0, 0);
    assert.equal(again.repeats, 1);
  } finally {
    ledger.close();
  }
});
