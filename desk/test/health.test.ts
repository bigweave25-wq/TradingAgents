import assert from "node:assert/strict";
import { test } from "node:test";
import { dataOutages, noteDataOutage } from "../src/agents/chief.ts";
import { Ledger } from "../src/core/db.ts";
import { dataFetch, REQUEST_TIMEOUT_MS } from "../src/core/guard.ts";
import { DataError } from "../src/data/provider.ts";
import { tauric } from "../src/data/tauric.ts";

test("a scan with no market data is a problem for the Chief until prices come back", () => {
  const ledger = new Ledger(":memory:");
  assert.deepEqual(dataOutages(ledger), []);
  noteDataOutage(ledger, "morning scan", ["SPY: could not reach the data source: timed out"]);
  noteDataOutage(ledger, "crypto scan", []);
  assert.deepEqual(dataOutages(ledger), [
    "the morning scan got no market data (could not reach the data source: timed out)",
    "the crypto scan got no market data (no reason given)",
  ]);
  noteDataOutage(ledger, "morning scan", null);
  assert.deepEqual(dataOutages(ledger), ["the crypto scan got no market data (no reason given)"]);
  noteDataOutage(ledger, "intraday scan", ["all: no market data"]);
  assert.ok(dataOutages(ledger).includes("the intraday scan got no market data (no market data)"));
});

test("every data request carries a time limit", async () => {
  assert.ok(REQUEST_TIMEOUT_MS > 0 && REQUEST_TIMEOUT_MS <= 120_000);
  const real = globalThis.fetch;
  let signal: AbortSignal | undefined;
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    signal = init?.signal ?? undefined;
    return new Response("{}");
  }) as typeof fetch;
  try {
    await dataFetch("https://api.tauric.ai/v1/x");
  } finally {
    globalThis.fetch = real;
  }
  assert.ok(signal instanceof AbortSignal);
});

test("a missing data key fails at once, without retry waits", async () => {
  const saved = process.env.TAURIC_API_KEY;
  delete process.env.TAURIC_API_KEY;
  const t0 = Date.now();
  try {
    await assert.rejects(tauric.dailyBars("AAPL"), DataError);
  } finally {
    if (saved !== undefined) process.env.TAURIC_API_KEY = saved;
  }
  assert.ok(Date.now() - t0 < 500, "no 1s + 2s backoff");
});
