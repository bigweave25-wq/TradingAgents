import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { test } from "node:test";
import {
  checkRequest,
  DATA_HOSTS,
  DataStalledError,
  dataFetch,
  dataStall,
  GuardError,
  MAX_TIMEOUTS_IN_A_ROW,
  resetDataStall,
} from "../src/core/guard.ts";
import { alpacaDaily } from "../src/data/alpacaDaily.ts";
import { DataError } from "../src/data/provider.ts";

const SRC = join(import.meta.dirname, "..", "src");

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? sourceFiles(path) : path.endsWith(".ts") ? [path] : [];
  });
}

test("the guard allows only GET requests to market data hosts", () => {
  assert.equal(checkRequest("https://api.tauric.ai/v1/securities/AAPL/history").host, "api.tauric.ai");
  assert.equal(checkRequest("https://data.alpaca.markets/v2/stocks/AAPL/bars").host, "data.alpaca.markets");
  for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
    assert.throws(() => checkRequest("https://api.tauric.ai/v1/x", method), GuardError);
  }
  for (const url of [
    "https://paper-api.alpaca.markets/v2/orders",
    "https://api.alpaca.markets/v2/orders",
    "https://api.webull.com/openapi/trade/order/place",
    "http://api.tauric.ai/v1/x",
    "https://example.com/",
  ]) {
    assert.throws(() => checkRequest(url), GuardError, url);
  }
});

test("no broker trading host is on the data list", () => {
  for (const host of DATA_HOSTS) assert.doesNotMatch(host, /paper-api|^api\.alpaca|webull/);
});

test("the desk's code has no order code and no network calls outside the guard", () => {
  const forbidden: [RegExp, string][] = [
    [/\/v2\/orders/, "a broker order endpoint"],
    [/paper-api\.alpaca|(?<![\w.])api\.alpaca\.markets/, "Alpaca's trading API"],
    [/webull/i, "Webull"],
    [/place_?order|submit_?order|placeOrder|submitOrder|createOrder/i, "an order call"],
  ];
  for (const file of sourceFiles(SRC)) {
    const text = readFileSync(file, "utf8");
    const name = relative(SRC, file);
    for (const [pattern, what] of forbidden) assert.doesNotMatch(text, pattern, `${name} mentions ${what}`);
    if (name !== join("core", "guard.ts")) {
      assert.doesNotMatch(
        text,
        /\bfetch\(/,
        `${name} calls fetch directly; use dataFetch from core/guard.ts`,
      );
      // Other ways out to the network, past the guard's allowlist.
      assert.doesNotMatch(
        text,
        /["'](node:)?(https?|http2|net|tls|dgram|child_process|worker_threads)["']|\bfetch\b\s*[,;)}]|globalThis\.fetch|XMLHttpRequest|WebSocket\(/,
        `${name} reaches the network or a shell outside core/guard.ts`,
      );
    }
  }
});

test("every execution adapter in the desk is a paper adapter", () => {
  const adapters = sourceFiles(SRC).filter((f) =>
    /implements ExecutionAdapter/.test(readFileSync(f, "utf8")),
  );
  assert.deepEqual(
    adapters.map((f) => relative(SRC, f)),
    [join("exec", "paper.ts")],
    "the paper adapter is the only one",
  );
  for (const file of sourceFiles(SRC)) {
    assert.doesNotMatch(readFileSync(file, "utf8"), /paper\s*[=:]\s*false/, relative(SRC, file));
  }
});

test("the strategy lab and its rules import no AI agent: the past is graded by code only", () => {
  const lab = [
    ...sourceFiles(join(SRC, "lab")),
    join(SRC, "engine", "library.ts"),
    join(SRC, "engine", "levels.ts"),
    join(SRC, "engine", "customRule.ts"),
  ];
  for (const file of lab) {
    const text = readFileSync(file, "utf8");
    assert.doesNotMatch(
      text,
      /from "\.\.\/agents\/|from "\.\/agents\//,
      `${relative(SRC, file)} imports an AI agent`,
    );
  }
});

test("a data server that times out a few times in a row stops the run's data requests at once", async () => {
  const real = globalThis.fetch;
  let calls = 0;
  let stall = true;
  globalThis.fetch = (async () => {
    calls++;
    if (stall) throw new DOMException("The operation timed out.", "TimeoutError");
    return new Response("{}");
  }) as typeof fetch;
  try {
    resetDataStall();
    const url = "https://api.tauric.ai/v1/securities/AAPL/history";
    // A success in between resets the count: only timeouts in a row stop the run.
    await assert.rejects(dataFetch(url));
    stall = false;
    await dataFetch(url);
    stall = true;
    for (let i = 0; i < MAX_TIMEOUTS_IN_A_ROW; i++)
      await assert.rejects(dataFetch(url), { name: "TimeoutError" });
    assert.match(dataStall() ?? "", /timed out 3 times in a row/);
    const before = calls;
    await assert.rejects(dataFetch(url), DataStalledError);
    assert.equal(calls, before, "no more requests go out");
    // The data code gives up at once instead of retrying with waits.
    let waited = 0;
    const alpaca = alpacaDaily({ keyId: "k", secret: "s" }, dataFetch, undefined, async (ms) => {
      waited += ms;
    });
    await assert.rejects(alpaca.dailyBars("AAPL"), DataError);
    assert.equal(waited, 0, "no retry waits once stalled");
  } finally {
    globalThis.fetch = real;
    resetDataStall();
  }
});
