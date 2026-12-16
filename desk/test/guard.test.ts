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
import { alpacaDayMinutes, alpacaMinutes, alpacaSnapshots } from "../src/data/alpaca.ts";
import { alpacaDaily } from "../src/data/alpacaDaily.ts";
import { DataError } from "../src/data/provider.ts";
import { tauric } from "../src/data/tauric.ts";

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
    if (name !== join("core", "guard.ts")) assert.deepEqual(networkLeaks(text), [], name);
  }
});

/** Modules the desk may load with require() or import(): a picture library, no network. */
const LOADABLE = new Set(["@resvg/resvg-js"]);

/** Every way the text could reach the network or a shell past core/guard.ts, in plain words. */
function networkLeaks(text: string): string[] {
  const out: string[] = [];
  if (/\bfetch\(/.test(text)) out.push("calls fetch directly; use dataFetch from core/guard.ts");
  // Network, name-lookup and shell modules, in any quotes (backticks too), with or without a subpath.
  if (
    /["'`](node:)?(https?|http2|net|tls|dgram|dns|child_process|worker_threads|undici)(\/[\w/]*)?["'`]/.test(
      text,
    )
  )
    out.push("loads a network or shell module");
  if (/\bfetch\b\s*[,;)}]|globalThis\.fetch|XMLHttpRequest|WebSocket\(/.test(text))
    out.push("reaches the network outside core/guard.ts");
  // fetch by a computed name, or any global looked up by one: globalThis["fetch"], globalThis[name].
  if (/\[\s*["'`]fetch["'`]\s*\]|\b(globalThis|global)\s*\[/.test(text))
    out.push("looks up a global by a computed name");
  // Code built from strings can do anything.
  if (/\bnew\s+Function\s*\(|\beval\s*\(/.test(text)) out.push("runs code built from a string");
  // createRequire only as "const require = createRequire(...)", so the require() check below covers it.
  for (const m of text.matchAll(/^.*\bcreateRequire\s*\(.*$/gm))
    if (!/\bconst require = createRequire\(/.test(m[0]))
      out.push("keeps createRequire's result under another name");
  // require() and import(): only a plain string naming an allowed module.
  for (const m of text.matchAll(/\b(require|import)\s*\(\s*([^)]*?)\s*\)/g)) {
    const arg = /^(["'`])([^"'`$]+)\1$/.exec(m[2] ?? "");
    if (!arg?.[2] || !LOADABLE.has(arg[2])) out.push(`${m[1]}(${m[2]}) loads a module off the list`);
  }
  return out;
}

test("the network check catches backtick imports, require() and loading by a variable", () => {
  assert.deepEqual(
    networkLeaks('const { Resvg } = require("@resvg/resvg-js") as typeof import("@resvg/resvg-js");'),
    [],
  );
  assert.deepEqual(networkLeaks("const require = createRequire(import.meta.url);"), []);
  for (const bad of [
    "const https = await import(`node:https`);",
    'const net = require("net");',
    "const mod = require(name);",
    'const { request } = await import("undici");',
    "const x = await import(`./` + file);",
    'const f = globalThis["fetch"];',
    "const f = globalThis[name];",
    'const r = createRequire(import.meta.url);\nr("node:" + "ht" + "tps");',
    'import { lookup } from "node:dns";',
    'import { lookup } from "node:dns/promises";',
    'const go = new Function("return " + "fe" + "tch");',
  ])
    assert.notDeepEqual(networkLeaks(bad), [], bad);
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

test("once the data server stalls, Tauric gives up at once with the stall, not after its retries", async () => {
  const real = globalThis.fetch;
  const key = process.env.TAURIC_API_KEY;
  globalThis.fetch = (async () => {
    throw new DOMException("The operation timed out.", "TimeoutError");
  }) as typeof fetch;
  try {
    resetDataStall();
    process.env.TAURIC_API_KEY = "test-key";
    const url = "https://api.tauric.ai/v1/securities/AAPL/history";
    for (let i = 0; i < MAX_TIMEOUTS_IN_A_ROW; i++) await assert.rejects(dataFetch(url));
    const started = Date.now();
    // Without the stop it would wait and retry, then say "could not reach".
    await assert.rejects(tauric.dailyBars("AAPL"), (e: Error) => {
      assert.ok(e instanceof DataError);
      assert.match(e.message, /timed out 3 times in a row/);
      return true;
    });
    assert.ok(Date.now() - started < 500, "no retry waits once stalled");
  } finally {
    globalThis.fetch = real;
    if (key === undefined) delete process.env.TAURIC_API_KEY;
    else process.env.TAURIC_API_KEY = key;
    resetDataStall();
  }
});

test("a stalled or dropped Alpaca request is a DataError, so an intraday run records an outage", async () => {
  const keys = { keyId: "k", secret: "s" };
  assert.ok(new DataStalledError("stalled") instanceof DataError, "the stall is a DataError");
  const timeout = (async () => {
    throw new DOMException("The operation timed out.", "TimeoutError");
  }) as typeof dataFetch;
  const stalled = (async () => {
    throw new DataStalledError("the data server timed out 3 times in a row");
  }) as typeof dataFetch;
  for (const get of [timeout, stalled]) {
    await assert.rejects(alpacaSnapshots(keys, ["AAPL"], get), DataError);
    await assert.rejects(alpacaMinutes(keys, get).minuteBars("AAPL", "2026-12-15"), DataError);
    await assert.rejects(alpacaDayMinutes(keys, "AAPL", "2026-12-15", get), DataError);
  }
  // A guard refusal is never turned into missing data.
  const refused = (async () => {
    throw new GuardError("paper-only guard: refused");
  }) as typeof dataFetch;
  await assert.rejects(alpacaSnapshots(keys, ["AAPL"], refused), GuardError);
});
