import assert from "node:assert/strict";
import { test } from "node:test";
import { bucketOf } from "../src/core/buckets.ts";
import { loadRecipes } from "../src/core/config.ts";
import { Ledger } from "../src/core/db.ts";
import { checkUniverseRequest, GuardError } from "../src/core/guard.ts";
import type { Bar, Recipe } from "../src/core/types.ts";
import { alpacaDaily, type BatchDailyBars, withFallback } from "../src/data/alpacaDaily.ts";
import { DataError } from "../src/data/provider.ts";
import { averageRangePct, parseDirectory, scanSymbols } from "../src/data/universe.ts";
import {
  CRYPTO_POSITION_MULTIPLE,
  cryptoScan,
  dollarVolume,
  futuresScan,
  standInSetup,
} from "../src/flow/crypto.ts";
import { deskState } from "../src/flow/state.ts";
import { CONFIG, fakeProvider, recipe, series } from "./helpers.ts";

const KEYS = { keyId: "id", secret: "secret" };
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

test("the guard lets the desk read the symbol directory and nothing else on that host", () => {
  assert.ok(checkUniverseRequest("https://www.nasdaqtrader.com/dynamic/SymDir/nasdaqtraded.txt"));
  assert.throws(
    () => checkUniverseRequest("https://www.nasdaqtrader.com/dynamic/SymDir/nasdaqtraded.txt", "POST"),
    GuardError,
  );
  assert.throws(() => checkUniverseRequest("https://www.nasdaqtrader.com/trader.aspx"), GuardError);
  assert.throws(
    () => checkUniverseRequest("http://www.nasdaqtrader.com/dynamic/SymDir/nasdaqtraded.txt"),
    GuardError,
  );
});

test("the symbol directory keeps plain shares and ETFs, not warrants, units, tests or odd tickers", () => {
  const text = [
    "Nasdaq Traded|Symbol|Security Name|Listing Exchange|Market Category|ETF|Round Lot Size|Test Issue|Financial Status|CQS Symbol|NASDAQ Symbol|NextShares",
    "Y|AAPL|Apple Inc. - Common Stock|Q|Q|N|100|N|N||AAPL|N",
    "Y|SPY|SPDR S&P 500 ETF Trust|P| |Y|100|N||SPY|SPY|N",
    "Y|ABCDW|Abcd Corp - Warrants|Q|S|N|100|N|N||ABCDW|N",
    "Y|XYZU|Xyz Acquisition Corp - Units|Q|S|N|100|N|N||XYZU|N",
    "Y|ZVZZT|NASDAQ TEST STOCK|Q|G|N|100|Y|N||ZVZZT|N",
    "Y|BRK.B|Berkshire Hathaway Inc. Class B|N| |N|100|N||BRK.B|BRK=B|N",
    "N|OLD|Old Corp - Common Stock|Q|Q|N|100|N|N||OLD|N",
    "File Creation Time: 1214202608:01|||||||||||",
  ].join("\n");
  assert.deepEqual(parseDirectory(text), ["AAPL", "SPY"]);
});

test("Alpaca daily bars load many symbols per call, page through, and fall back from SIP to IEX", async () => {
  const urls: string[] = [];
  const get = async (url: string) => {
    urls.push(url);
    const q = new URL(url).searchParams;
    if (q.get("feed") === "sip") return json({ message: "forbidden" }, 403);
    if (!q.get("page_token"))
      return json({
        bars: { AAA: [{ t: "2026-12-10T05:00:00Z", o: 1, h: 2, l: 0.5, c: 1.5, v: 100 }] },
        next_page_token: "p2",
      });
    return json({
      bars: {
        AAA: [{ t: "2026-12-11T05:00:00Z", o: 1.5, h: 2, l: 1, c: 1.8, v: 200 }],
        BBB: [{ t: "2026-12-11T05:00:00Z", o: 9, h: 10, l: 8, c: 9.5, v: 50 }],
      },
      next_page_token: null,
    });
  };
  const data = alpacaDaily(KEYS, get as never, () => new Date("2026-12-14T15:00:00Z"));
  await data.prefetch(["AAA", "BBB"], "2026-12-01");
  assert.equal(urls.length, 3);
  assert.ok(urls.every((u) => u.startsWith("https://data.alpaca.markets/v2/stocks/bars?")));
  assert.match(urls[0] ?? "", /symbols=AAA%2CBBB/);
  assert.deepEqual(
    (await data.dailyBars("AAA", "2026-12-01")).map((b) => [b.date, b.close]),
    [
      ["2026-12-10", 1.5],
      ["2026-12-11", 1.8],
    ],
  );
  assert.equal(urls.length, 3, "served from the batch, no new call");
  await assert.rejects(data.dailyBars("CCC", "2026-12-01"), DataError);
});

test("crypto bars are dated by UTC day and the day still trading is left out", async () => {
  const get = async (url: string) => {
    assert.match(url, /^https:\/\/data\.alpaca\.markets\/v1beta3\/crypto\/us\/bars\?/);
    return json({
      bars: {
        "BTC/USD": [
          { t: "2026-12-12T00:00:00Z", o: 1, h: 2, l: 0.5, c: 1.5, v: 10 },
          { t: "2026-12-13T00:00:00Z", o: 1.5, h: 2, l: 1, c: 1.8, v: 10 },
          { t: "2026-12-14T00:00:00Z", o: 1.8, h: 2, l: 1, c: 1.9, v: 10 },
        ],
      },
    });
  };
  const data = alpacaDaily(null, get as never, () => new Date("2026-12-14T00:38:00Z"));
  const bars = await data.dailyBars("BTC/USD", "2026-12-01");
  assert.deepEqual(
    bars.map((b) => b.date),
    ["2026-12-12", "2026-12-13"],
  );
});

test("a symbol the first source lacks comes from the second", async () => {
  const a = fakeProvider(new Map());
  const b = fakeProvider(new Map([["ZZZ", series(3, () => 10)]]));
  assert.equal((await withFallback(a, b).dailyBars("ZZZ")).length, 3);
});

function fakeBatch(data: Map<string, Bar[]>): BatchDailyBars & { prefetched: string[][] } {
  const inner = fakeProvider(data);
  const prefetched: string[][] = [];
  return {
    ...inner,
    prefetched,
    async prefetch(symbols) {
      prefetched.push([...symbols]);
    },
  };
}

test("cash-like funds that range a few cents a day stay out of the scan list", async () => {
  const ledger = new Ledger(":memory:");
  try {
    const names = Array.from(
      { length: 1200 },
      (_, i) =>
        `Z${String(i)
          .padStart(4, "0")
          .replace(/\d/g, (d) => String.fromCharCode(65 + Number(d)))}`,
    );
    const header = "Nasdaq Traded|Symbol|Security Name|Test Issue";
    const directory = [header, ...names.map((s) => `Y|${s}|${s} Inc. - Common Stock|N`)].join("\n");
    const prices = new Map<string, Bar[]>();
    const recent = (close: number, volume: number, half: number) =>
      series(25, () => close, "2026-11-02").map((b) => ({
        ...b,
        high: close + half,
        low: close - half,
        volume,
      }));
    prices.set(names[0] ?? "", recent(110.18, 4e6, 0.01)); // a T-bill fund: a 0.02% range
    prices.set(names[1] ?? "", recent(100, 4e6, 1)); // a stock: a 2% range
    const config = { ...CONFIG, watchlist: ["SPY"], universe: { allStocks: true, maxSymbols: 10 } };
    const got = await scanSymbols(ledger, config, fakeBatch(prices), {
      now: new Date("2026-12-07T13:00:00Z"),
      directory: async () => directory,
    });
    assert.deepEqual(got.symbols, ["SPY", names[1]]);
    assert.ok(averageRangePct(recent(110.18, 1, 0.01)) < 0.03);
    assert.ok(averageRangePct(recent(100, 1, 1)) > 1.9);
  } finally {
    ledger.close();
  }
});

test("all-stocks mode scans the liquid names, most traded first, and keeps the list for the day", async () => {
  const ledger = new Ledger(":memory:");
  try {
    const names = Array.from(
      { length: 1200 },
      (_, i) =>
        `Q${String.fromCharCode(65 + (i % 26))}${String.fromCharCode(65 + (Math.floor(i / 26) % 26))}${String.fromCharCode(65 + Math.floor(i / 676))}`,
    );
    const header = "Nasdaq Traded|Symbol|Security Name|Test Issue";
    const directory = [header, ...names.map((s) => `Y|${s}|${s} Inc. - Common Stock|N`)].join("\n");
    const prices = new Map<string, Bar[]>();
    const recent = (close: number, volume: number) =>
      series(25, () => close, "2026-11-02").map((b) => ({ ...b, volume }));
    prices.set(names[0] ?? "", recent(50, 5e6)); // $250M a day
    prices.set(names[1] ?? "", recent(100, 4e6)); // $400M a day
    prices.set(names[2] ?? "", recent(3, 9e6)); // under $5
    prices.set(names[3] ?? "", recent(80, 2e5)); // thin
    const config = { ...CONFIG, watchlist: ["SPY"], universe: { allStocks: true, maxSymbols: 10 } };
    const now = new Date("2026-12-07T13:00:00Z");
    const batch = fakeBatch(prices);
    const first = await scanSymbols(ledger, config, batch, { now, directory: async () => directory });
    assert.deepEqual(first.symbols, ["SPY", names[1], names[0]]);
    assert.match(first.note, /2 liquid US stocks and ETFs, of 1200 listed/);
    const again = await scanSymbols(ledger, config, batch, {
      now,
      directory: async () => {
        throw new Error("should not be read twice in a day");
      },
    });
    assert.deepEqual(again.symbols, first.symbols);
    const broken = await scanSymbols(ledger, config, batch, {
      now: new Date("2026-12-08T13:00:00Z"),
      directory: async () => {
        throw new DataError("the symbol directory answered 503");
      },
    });
    assert.deepEqual(broken.symbols, first.symbols, "yesterday's list stands in");
    const off = await scanSymbols(
      ledger,
      { ...config, universe: { allStocks: false, maxSymbols: 10 } },
      batch,
      { now },
    );
    assert.deepEqual(off.symbols, ["SPY"]);
  } finally {
    ledger.close();
  }
});

test("crypto ideas keep their own record: sized in fractions, graded next UTC day, outside the account", async () => {
  const ledger = new Ledger(":memory:");
  try {
    const up = series(80, (i) => 50 + i * 0.5);
    const last = up.at(-1)?.date ?? "";
    const config = {
      ...CONFIG,
      crypto: { symbols: ["BTC/USD", "ETH/USD"], riskPerTradePct: 0.25, maxPerDay: 1 },
    };
    const data = new Map([
      ["BTC/USD", up],
      ["ETH/USD", up.map((b) => ({ ...b }))],
    ]);
    const now = new Date(`${last}T23:59:00Z`);
    const result = await cryptoScan({
      ledger,
      config,
      recipes: [recipe("long")],
      provider: fakeProvider(data),
      now,
    });
    assert.equal(result.day, last);
    assert.equal(result.ideas.length, 1, "one a day");
    assert.equal(result.logged, 1);
    const [idea] = result.ideas;
    assert.ok(idea);
    assert.equal(bucketOf(idea.proposal.id), "crypto");
    assert.ok(idea.quantity > 0 && idea.riskDollars <= (CONFIG.account.size * 0.25) / 100 + 0.01);
    assert.match(idea.text, /^CRYPTO IDEA \(paper, own record\): BUY BTC\/USD/);
    assert.equal(ledger.alertsFor(last).length, 0, "no stock alert spent");
    // The sent idea keeps its bars and recipe for `desk replay`; the one over budget doesn't need them.
    assert.equal(ledger.snapshot(idea.proposal.id)?.bars.at(-1)?.date, last);
    // The strategy panel's line, as on the morning list's alerts.
    assert.match(idea.text, /\nPANEL: no other strategy flagged it\.$/);

    // The next UTC day's bar grades it; the stock account doesn't move.
    const next = new Date(`${last}T12:00:00Z`);
    next.setUTCDate(next.getUTCDate() + 1);
    const day2 = next.toISOString().slice(0, 10);
    const close = up.at(-1)?.close ?? 0;
    for (const s of ["BTC/USD", "ETH/USD"])
      data.get(s)?.push({
        date: day2,
        open: close,
        high: close + 40,
        low: close - 0.1,
        close: close + 30,
        volume: 1e6,
      });
    const later = await cryptoScan({
      ledger,
      config,
      recipes: [recipe("long")],
      provider: fakeProvider(data),
      now: new Date(`${day2}T23:59:00Z`),
    });
    assert.equal(later.review.graded.length, 2);
    assert.equal(deskState(ledger, config, day2).equity, config.account.size);
  } finally {
    ledger.close();
  }
});

test("futures ideas use ETF stand-ins, say so, size whole shares and keep out of the stock scan", async () => {
  const ledger = new Ledger(":memory:");
  try {
    const up = series(80, (i) => 50 + i * 0.5);
    const last = up.at(-1)?.date ?? "";
    const config = {
      ...CONFIG,
      futures: { standIns: { GLD: "gold futures" }, riskPerTradePct: 0.25, maxPerDay: 2 },
    };
    const result = await futuresScan({
      ledger,
      config,
      recipes: [recipe("long")],
      provider: fakeProvider(new Map([["GLD", up]])),
      now: new Date(`${last}T23:00:00Z`),
    });
    const [idea] = result.ideas;
    assert.ok(idea);
    assert.equal(bucketOf(idea.proposal.id), "futures");
    assert.ok(Number.isInteger(idea.quantity) && idea.quantity > 0);
    assert.match(idea.text, /^FUTURES\/COMMODITY IDEA .*BUY GLD \(stand-in for gold futures\)/);
    assert.match(idea.text, /no free futures prices/);
    // Kept for `desk replay`, with the share floor off as the stand-in ran it.
    assert.equal(ledger.snapshot(idea.proposal.id)?.recipe.genes.minAvgVolume, 0);
    assert.match(idea.text, /\nPANEL: /);

    // GLD stays out of the all-stocks list: it lives in its own record.
    ledger.setState("universe:2026-12-07", JSON.stringify(["AAPL", "GLD"]));
    const wide = await scanSymbols(
      ledger,
      { ...config, watchlist: ["SPY"], universe: { allStocks: true, maxSymbols: 10 } },
      fakeBatch(new Map()),
      { now: new Date("2026-12-07T13:00:00Z") },
    );
    assert.deepEqual(wide.symbols, ["SPY", "AAPL"]);
  } finally {
    ledger.close();
  }
});

// The real champion, with its $5 and 1,000,000-share floors.
const CHAMPION = loadRecipes().find((r) => r.name === "rico-breakout-long");

test("crypto can produce an idea at real coin volumes: the share floors skip pairs", async () => {
  assert.ok(CHAMPION && CHAMPION.genes.minAvgVolume === 1_000_000);
  const ledger = new Ledger(":memory:");
  try {
    // Alpaca's 20-day volumes are in coins: about 6 BTC, 40 ETH and 800 SOL a day.
    const coin = (start: number, step: number, volume: number) =>
      series(80, (i) => start + i * step).map((b) => ({ ...b, volume }));
    const data = new Map([
      ["BTC/USD", coin(90_000, 60, 6)],
      ["ETH/USD", coin(3_000, 5, 40)],
      ["SOL/USD", coin(150, 0.5, 800)],
    ]);
    const last = data.get("BTC/USD")?.at(-1)?.date ?? "";
    const result = await cryptoScan({
      ledger,
      config: { ...CONFIG, crypto: { symbols: [...data.keys()], riskPerTradePct: 0.25, maxPerDay: 3 } },
      recipes: [CHAMPION],
      provider: fakeProvider(data),
      now: new Date(`${last}T23:59:00Z`),
    });
    // Every pair gets its idea. These three rise in step, so the linked-trade rule sends one of them.
    assert.deepEqual(
      ledger
        .proposals()
        .map((p) => p.symbol)
        .sort(),
      ["BTC/USD", "ETH/USD", "SOL/USD"],
    );
    assert.equal(result.ideas.length, 1);
    // A stock at the same volume still gets nothing.
    const stock = await futuresScan({
      ledger,
      config: { ...CONFIG, futures: { standIns: { THIN: "test" }, riskPerTradePct: 0.25, maxPerDay: 2 } },
      recipes: [CHAMPION],
      provider: fakeProvider(new Map([["THIN", coin(90, 0.5, 6)]])),
      now: new Date(`${last}T23:00:00Z`),
    });
    assert.equal(stock.ideas.length, 0);
  } finally {
    ledger.close();
  }
});

test("futures stand-ins are judged by dollars traded a day, the stock floor's $5M worth", () => {
  assert.ok(CHAMPION);
  const etf = (price: number, shares: number) =>
    series(80, (i) => price + i * 0.05).map((b) => ({ ...b, volume: shares }));
  // About SOYB's 40,000 shares at $22: about $1M a day, under the $5M floor, so still no idea.
  const soyb = etf(22, 40_000);
  assert.ok((dollarVolume(soyb) ?? 0) < 5_000_000);
  assert.equal(standInSetup("SOYB", soyb, CHAMPION), null);
  // A $300 fund trading 50,000 shares ($15M a day) is liquid, though under 1,000,000 shares.
  const rich = etf(300, 50_000);
  assert.ok(standInSetup("RICH", rich, CHAMPION), "the share count alone no longer blocks it");
  // The price floor still holds, and the dollar floor is never lower than the stock floor in dollars.
  assert.equal(standInSetup("CHEAP", etf(3, 5_000_000), CHAMPION), null);
  assert.equal(standInSetup("SHORT", rich.slice(-15), CHAMPION), null);
});

test("the futures scan itself uses the dollar floor: a $300 fund at 50,000 shares a day gets an idea", async () => {
  assert.ok(CHAMPION);
  const ledger = new Ledger(":memory:");
  try {
    const rich = series(80, (i) => 300 + i * 0.05).map((b) => ({ ...b, volume: 50_000 }));
    const last = rich.at(-1)?.date ?? "";
    const result = await futuresScan({
      ledger,
      config: {
        ...CONFIG,
        futures: { standIns: { RICH: "test futures" }, riskPerTradePct: 0.25, maxPerDay: 2 },
      },
      recipes: [CHAMPION],
      provider: fakeProvider(new Map([["RICH", rich]])),
      now: new Date(`${last}T23:00:00Z`),
    });
    assert.deepEqual(
      result.ideas.map((i) => i.proposal.symbol),
      ["RICH"],
      "the share count alone no longer blocks it",
    );
  } finally {
    ledger.close();
  }
});

test("a thin crypto pair gets no idea: a pair must trade 4 times the largest position in dollars a day", async () => {
  assert.ok(CHAMPION);
  const ledger = new Ledger(":memory:");
  try {
    // The test account is $10,000 at 25% a position: the floor is $10,000 traded a day.
    const floor = (CRYPTO_POSITION_MULTIPLE * CONFIG.account.size * CONFIG.risk.maxPositionPct) / 100;
    assert.equal(floor, 10_000);
    const coin = (start: number, volume: number) =>
      series(80, (i) => start + i * (start / 1500)).map((b) => ({ ...b, volume }));
    const data = new Map([
      ["THIN/USD", coin(150, 20)], // about $3,500 a day
      ["ETH/USD", coin(3_000, 40)], // about $140,000 a day
    ]);
    const last = data.get("ETH/USD")?.at(-1)?.date ?? "";
    const result = await cryptoScan({
      ledger,
      config: { ...CONFIG, crypto: { symbols: [...data.keys()], riskPerTradePct: 0.25, maxPerDay: 3 } },
      recipes: [CHAMPION],
      provider: fakeProvider(data),
      now: new Date(`${last}T23:59:00Z`),
    });
    assert.deepEqual(
      result.ideas.map((i) => i.proposal.symbol),
      ["ETH/USD"],
    );
    assert.ok(!ledger.proposals().some((p) => p.symbol === "THIN/USD"), "not even logged");
  } finally {
    ledger.close();
  }
});

test("a crypto scan told to stop (taps unread) logs its ideas but sends none", async () => {
  const ledger = new Ledger(":memory:");
  try {
    const up = series(80, (i) => 50 + i * 0.5);
    const last = up.at(-1)?.date ?? "";
    const result = await cryptoScan({
      ledger,
      config: { ...CONFIG, crypto: { symbols: ["BTC/USD"], riskPerTradePct: 0.25, maxPerDay: 2 } },
      recipes: [recipe("long")],
      provider: fakeProvider(new Map([["BTC/USD", up]])),
      now: new Date(`${last}T23:59:00Z`),
      stopped: "your taps could not be read",
    });
    assert.equal(result.stopped, "your taps could not be read");
    assert.equal(result.ideas.length, 0);
    assert.equal(result.logged, 1);
    assert.ok(ledger.proposals().every((p) => p.status === "shadow"));
  } finally {
    ledger.close();
  }
});

test("a benched champion's crypto and futures ideas are graded in shadow and take no place", async () => {
  const up = series(80, (i) => 50 + i * 0.5);
  const last = up.at(-1)?.date ?? "";
  const benched = recipe("benched");
  const playing = recipe("playing", { target2R: 4 });
  const config = {
    ...CONFIG,
    crypto: { symbols: ["BTC/USD"], riskPerTradePct: 0.25, maxPerDay: 1 },
    futures: { standIns: { GLD: "gold futures" }, riskPerTradePct: 0.25, maxPerDay: 1 },
  };
  const provider = fakeProvider(
    new Map([
      ["BTC/USD", up],
      ["GLD", up],
    ]),
  );
  for (const scan of [cryptoScan, futuresScan]) {
    const run = async (recipes: Recipe[], bench: string) => {
      const ledger = new Ledger(":memory:");
      try {
        ledger.setState(`benched:${benched.id}`, bench);
        const now = new Date(`${last}T23:59:00Z`);
        const result = await scan({ ledger, config, recipes, provider, now });
        const rows = ledger.proposals().map((p) => ({ id: p.recipeId.split("~")[0], status: p.status }));
        return { sent: result.ideas.map((i) => i.proposal.recipeId.split("~")[0]), rows, result };
      } finally {
        ledger.close();
      }
    };
    const alone = await run([benched], "its last 24 graded ideas over 6 days average -0.20R");
    assert.deepEqual(alone.sent, [], `${scan.name}: nothing is sent`);
    assert.deepEqual(
      alone.rows,
      [{ id: benched.id, status: "shadow" }],
      "but it is still logged, to be graded",
    );
    assert.equal(alone.result.logged, 1);

    // It comes first in the list, but the one place of the day goes to the champion still in play.
    const both = await run([benched, playing], "it fell 8.4R below its best (the limit is 8R)");
    assert.deepEqual(both.sent, [playing.id]);

    // Reinstated (the self-review clears the bench), it alerts again.
    assert.deepEqual((await run([benched], "")).sent, [benched.id]);
  }
});

test("a cash-like stand-in (SHY: about 0.1% a day) gets no futures idea; the same fund moving 0.7% a day does", () => {
  assert.ok(CHAMPION);
  const quiet = series(80, (i) => 81.5 + i * 0.01).map((b) => ({
    ...b,
    open: b.close - 0.02,
    high: b.close + 0.05,
    low: b.close - 0.05,
    volume: 5_000_000,
  }));
  assert.ok(averageRangePct(quiet.slice(-20)) < 0.2, "the fixture is as quiet as SHY");
  assert.equal(standInSetup("SHY", quiet, CHAMPION), null);
  // The floor is the stock scan list's: 0.4% by default, and a settings value moves it.
  const lively = series(80, (i) => 300 + i * 0.05).map((b) => ({ ...b, volume: 50_000 }));
  assert.ok(averageRangePct(lively.slice(-20)) > 0.4);
  assert.ok(standInSetup("RICH", lively, CHAMPION));
  assert.equal(standInSetup("RICH", lively, CHAMPION, 5), null);
});

test("the futures scan leaves out an idea whose stop is under the minimum distance, and says how many", async () => {
  assert.ok(CHAMPION);
  const rich = series(80, (i) => 300 + i * 0.05).map((b) => ({ ...b, volume: 50_000 }));
  const last = rich.at(-1)?.date ?? "";
  const run = async (minStopPct: number) => {
    const ledger = new Ledger(":memory:");
    try {
      const result = await futuresScan({
        ledger,
        config: {
          ...CONFIG,
          risk: { ...CONFIG.risk, minStopPct },
          futures: { standIns: { RICH: "test futures" }, riskPerTradePct: 0.25, maxPerDay: 2 },
        },
        recipes: [CHAMPION],
        provider: fakeProvider(new Map([["RICH", rich]])),
        now: new Date(`${last}T23:00:00Z`),
      });
      return { result, logged: ledger.proposals().length };
    } finally {
      ledger.close();
    }
  };
  const normal = await run(0.3);
  assert.equal(normal.result.ideas.length, 1);
  assert.equal(normal.result.tooTight, 0);
  // A stop 50% from the entry is out of reach for any idea: nothing is sent and nothing is logged.
  const strict = await run(50);
  assert.equal(strict.result.ideas.length, 0);
  assert.equal(strict.result.tooTight, 1);
  assert.equal(strict.logged, 0, "an idea the stop rule blocks never enters the record");
});

test("two funds that move as one are one bet: the futures scan sends the first and shadows the second", async () => {
  // Two crude-oil funds that move together, and a gold fund that goes its own way.
  const oil = (scale: number) => series(80, (i) => scale * (50 + i * 0.5 + (i % 2 ? 0.6 : 0)));
  const gold = series(80, (i) => 50 + i * 0.5 + (i % 4 < 2 ? 0.6 : 0));
  const last = gold.at(-1)?.date ?? "";
  const run = async (names: string[], first: string[] = []) => {
    const ledger = new Ledger(":memory:");
    try {
      const all = new Map([
        ["USO", oil(1)],
        ["BNO", oil(1.1)],
        ["GLD", gold],
      ]);
      const scan = (symbols: string[]) =>
        futuresScan({
          ledger,
          config: {
            ...CONFIG,
            futures: {
              standIns: Object.fromEntries(symbols.map((s) => [s, `${s} futures`])),
              riskPerTradePct: 0.25,
              maxPerDay: 3,
            },
          },
          recipes: [recipe("long")],
          provider: fakeProvider(all),
          now: new Date(`${last}T23:00:00Z`),
        });
      const before = first.length ? (await scan(first)).ideas : [];
      // A run's id is its start time to the millisecond, so two runs in one millisecond would clash.
      if (first.length) await new Promise((resolve) => setTimeout(resolve, 5));
      const sent = [...before, ...(await scan(names)).ideas].map((i) => i.proposal.symbol).sort();
      const held = ledger.proposals().filter((p) => p.status === "shadow");
      const why = held.flatMap((p) => ledger.verdicts(p.id).map((v) => v.reason)).join("; ");
      return { sent, held: held.map((p) => p.symbol), why };
    } finally {
      ledger.close();
    }
  };
  const got = await run(["USO", "BNO", "GLD"]);
  assert.equal(got.sent.length, 2, "one oil fund and the gold fund");
  assert.ok(got.sent.includes("GLD"), "a fund that moves on its own is still sent");
  assert.equal(got.held.length, 1);
  assert.match(got.why, /futures: moves with open (USO|BNO) long, correlation 1\.00 .*graded in shadow/);

  // A second run the same day remembers what the first one sent.
  const twice = await run(["USO", "BNO"], ["USO"]);
  assert.deepEqual(twice.sent, ["USO"]);
  assert.deepEqual(twice.held, ["BNO"]);
});

test("two coins that move together are one bet: the crypto scan sends one, though the day has room for two", async () => {
  const ledger = new Ledger(":memory:");
  try {
    const up = series(80, (i) => 50 + i * 0.5 + (i % 2 ? 0.6 : 0));
    const last = up.at(-1)?.date ?? "";
    const result = await cryptoScan({
      ledger,
      config: {
        ...CONFIG,
        crypto: { symbols: ["BTC/USD", "ETH/USD"], riskPerTradePct: 0.25, maxPerDay: 2 },
      },
      recipes: [recipe("long")],
      provider: fakeProvider(
        new Map([
          ["BTC/USD", up],
          ["ETH/USD", up.map((b) => ({ ...b }))],
        ]),
      ),
      now: new Date(`${last}T23:59:00Z`),
    });
    assert.deepEqual(
      result.ideas.map((i) => i.proposal.symbol),
      ["BTC/USD"],
    );
    assert.equal(result.logged, 1, "the other is still logged and graded");
  } finally {
    ledger.close();
  }
});
