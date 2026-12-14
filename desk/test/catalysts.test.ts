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
