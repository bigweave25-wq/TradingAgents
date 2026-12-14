import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { estimatedEarnings, insiderLine, loadCatalysts } from "../src/data/catalysts.ts";

const FILE = {
  asOf: "2026-12-14",
  symbols: {
    NVDA: {
      insiders: { buys: 0, sells: 3, netDollars: -2_400_000 },
      nextEarnings: { date: "2026-12-16", basis: "8 past 8-K item 2.02 filings, every 91 days" },
    },
    AAPL: {
      insiders: { buys: 1, sells: 0, netDollars: 52_000 },
      nextEarnings: { date: "2027-01-29", basis: "x" },
    },
    MSFT: { insiders: { buys: 0, sells: 0, netDollars: 0 } },
  },
};

test("the catalysts file is read only while fresh", () => {
  const dir = mkdtempSync(join(tmpdir(), "cat-"));
  try {
    const path = join(dir, "catalysts.json");
    writeFileSync(path, JSON.stringify(FILE));
    assert.ok(loadCatalysts("2026-12-15", path));
    assert.equal(loadCatalysts("2026-12-20", path), null, "older than four days");
    assert.equal(loadCatalysts("2026-12-13", path), null, "written after the day asked about");
    assert.equal(loadCatalysts("2026-12-15", join(dir, "missing.json")), null);
    writeFileSync(path, "not json");
    assert.equal(loadCatalysts("2026-12-15", path), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the insider line counts open-market buys and sales, and is silent without any", () => {
  assert.equal(
    insiderLine(FILE.symbols.NVDA),
    "INSIDERS (Form 4, 30 days, open market): 0 buys, 3 sales, net $2.4M sold.",
  );
  assert.equal(
    insiderLine(FILE.symbols.AAPL),
    "INSIDERS (Form 4, 30 days, open market): 1 buy, 0 sales, net $52K bought.",
  );
  assert.equal(insiderLine(FILE.symbols.MSFT), null);
  assert.equal(insiderLine(undefined), null);
});

test("estimated report dates back up the calendar, never override it", () => {
  const est = estimatedEarnings(FILE, "2026-12-14", "2026-12-15");
  assert.deepEqual([...est.keys()], ["NVDA"]);
  assert.match(est.get("NVDA") ?? "", /may report earnings around 2026-12-16 \(estimated from 8 past 8-K/);
  const known = new Map([["NVDA", "reports earnings on 2026-12-17"]]);
  assert.equal(estimatedEarnings(FILE, "2026-12-14", "2026-12-15", known).size, 0);
  assert.equal(estimatedEarnings(null, "2026-12-14", "2026-12-15").size, 0);
});

test("Form 4 parsing keeps codes, shares and prices; the summary counts only P and S", async () => {
  const { insiderSummary, parseForm4 } = await import("../src/data/sec.ts");
  const xml = `<ownershipDocument>
    <nonDerivativeTable>
      <nonDerivativeTransaction><transactionCoding><transactionCode>P</transactionCode></transactionCoding>
        <transactionAmounts><transactionShares><value>1000</value></transactionShares>
        <transactionPricePerShare><value>10.5</value></transactionPricePerShare></transactionAmounts></nonDerivativeTransaction>
      <nonDerivativeTransaction><transactionCoding><transactionCode>S</transactionCode></transactionCoding>
        <transactionAmounts><transactionShares><value>200</value></transactionShares>
        <transactionPricePerShare><value>12</value></transactionPricePerShare></transactionAmounts></nonDerivativeTransaction>
      <nonDerivativeTransaction><transactionCoding><transactionCode>M</transactionCode></transactionCoding>
        <transactionAmounts><transactionShares><value>5000</value></transactionShares></transactionAmounts></nonDerivativeTransaction>
    </nonDerivativeTable></ownershipDocument>`;
  const trades = parseForm4(xml);
  assert.deepEqual(
    trades.map((t) => t.code),
    ["P", "S", "M"],
  );
  assert.deepEqual(insiderSummary(trades), { buys: 1, sells: 1, netDollars: 8100 });
});

test("the next earnings date is estimated only from a quarterly pattern", async () => {
  const { estimateNextEarnings } = await import("../src/data/sec.ts");
  const est = estimateNextEarnings(["2026-01-29", "2026-04-30", "2026-07-30", "2026-10-29"], "2026-12-14");
  assert.equal(est?.date, "2027-01-28");
  assert.match(est?.basis ?? "", /4 past 8-K item 2\.02 filings, every 91 days/);
  assert.equal(estimateNextEarnings(["2026-01-01", "2026-04-01"], "2026-06-01"), null);
  assert.equal(
    estimateNextEarnings(["2026-01-01", "2026-01-20", "2026-02-10", "2026-03-01"], "2026-06-01"),
    null,
  );
});

test("the evening refresh reads the SEC once a day and writes the file", async () => {
  const { Ledger } = await import("../src/core/db.ts");
  const { refreshCatalysts } = await import("../src/data/catalysts.ts");
  const dir = mkdtempSync(join(tmpdir(), "cat-"));
  const ledger = new Ledger(":memory:");
  const urls: string[] = [];
  const json = (x: unknown) => new Response(JSON.stringify(x));
  const get = async (url: string) => {
    urls.push(url);
    if (url.endsWith("company_tickers.json")) return json({ 0: { cik_str: 1, ticker: "ABC" } });
    if (url.includes("/submissions/"))
      return json({
        filings: {
          recent: {
            accessionNumber: ["0001-26-1", "0001-26-2", "0001-26-3", "0001-26-4"],
            filingDate: ["2026-12-10", "2026-10-29", "2026-07-30", "2026-04-30"],
            form: ["4", "8-K", "8-K", "8-K"],
            items: ["", "2.02,9.01", "2.02", "2.02"],
            primaryDocument: ["xslF345X05/f4.xml", "a.htm", "b.htm", "c.htm"],
          },
        },
      });
    return new Response(
      "<nonDerivativeTransaction><transactionCode>P</transactionCode><transactionShares><value>100</value></transactionShares><transactionPricePerShare><value>50</value></transactionPricePerShare></nonDerivativeTransaction>",
    );
  };
  try {
    const path = join(dir, "catalysts.json");
    const note = await refreshCatalysts({
      ledger,
      symbols: ["ABC", "BTC/USD", "ABC"],
      get,
      today: "2026-12-14",
      path,
      pause: async () => {},
    });
    assert.equal(note, "1 stocks read");
    assert.ok(
      urls.some((u) => u.endsWith("/1/0001261/f4.xml")),
      "reads the raw Form 4 XML",
    );
    const c = loadCatalysts("2026-12-14", path);
    assert.deepEqual(c?.symbols.ABC?.insiders, { buys: 1, sells: 0, netDollars: 5000 });
    assert.equal(c?.symbols.ABC?.nextEarnings?.date, "2027-01-28");
    const before = urls.length;
    assert.equal(
      await refreshCatalysts({
        ledger,
        symbols: ["ABC"],
        get,
        today: "2026-12-14",
        path,
        pause: async () => {},
      }),
      "already read today",
    );
    assert.equal(urls.length, before);
  } finally {
    ledger.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
