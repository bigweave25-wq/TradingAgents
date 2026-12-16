import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type Anthropic from "@anthropic-ai/sdk";
import { caseAgainst, caseLine } from "../src/agents/ivan.ts";
import { Ledger } from "../src/core/db.ts";
import { checkAiRequest, GuardError } from "../src/core/guard.ts";
import type { Bar, DeskConfig } from "../src/core/types.ts";
import { morningScan } from "../src/flow/morning.ts";
import { regimeOn, regimeVeto } from "../src/risk/regime.ts";
import { CONFIG, fakeProvider, recipe, series } from "./helpers.ts";

const LONG = recipe("long");
const SHORT = recipe("short", { side: "short" });
const NOW = new Date("2024-07-15T12:00:00Z");

function market(spyTrend: "up" | "down"): Map<string, Bar[]> {
  return new Map([
    ["UP1", series(80, (i) => 50 + i * 0.5)],
    ["DOWN", series(80, (i) => 120 - i * 0.5)],
    ["SPY", series(80, (i) => (spyTrend === "up" ? 400 + i : 480 - i))],
  ]);
}

const WITH_CHECKS: DeskConfig = {
  ...CONFIG,
  watchlist: ["UP1", "DOWN"],
  regime: { symbol: "SPY", days: 50 },
  caseAgainst: { model: "claude-opus-5-5" },
};

/** A stand-in for the Messages API that answers with fixed JSON text. */
function reply(
  text: string,
  stop: Anthropic.Message["stop_reason"] = "end_turn",
  seen: Anthropic.MessageCreateParamsNonStreaming[] = [],
): (p: Anthropic.MessageCreateParamsNonStreaming) => Promise<Anthropic.Message> {
  return async (params) => {
    seen.push(params);
    return {
      id: "msg",
      type: "message",
      role: "assistant",
      model: "claude-opus-5-5",
      stop_reason: stop,
      content: [{ type: "text", text, citations: null }],
      usage: { input_tokens: 10, output_tokens: 10 },
    } as unknown as Anthropic.Message;
  };
}

async function scanWith(
  spy: "up" | "down",
  ai?: { create: ReturnType<typeof reply> },
): Promise<{ ledger: Ledger; result: Awaited<ReturnType<typeof morningScan>> }> {
  const dir = mkdtempSync(join(tmpdir(), "desk-"));
  const ledger = new Ledger(":memory:");
  try {
    const result = await morningScan({
      ledger,
      config: WITH_CHECKS,
      recipes: [LONG, SHORT],
      provider: fakeProvider(market(spy)),
      alertsDir: dir,
      now: NOW,
      ...(ai ? { ai: { apiKey: undefined, create: ai.create } } : {}),
    });
    return { ledger, result };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("the market-mood rule reads SPY against its average and holds back longs only", () => {
  const bars = series(60, (i) => 100 - i);
  const r = regimeOn("SPY", bars, 50, bars.at(-1)?.date ?? "");
  assert.ok(r);
  assert.equal(r.trend, "down");
  assert.equal(regimeVeto("long", r), null, "below the trend, one long a day is still allowed");
  assert.match(regimeVeto("long", r, 1) ?? "", /downtrend under its 50-day average/);
  assert.equal(regimeVeto("short", r, 5), null);
  assert.equal(regimeOn("SPY", bars.slice(0, 10), 50, "2099-01-01"), null, "too little history");
  // As of an earlier date it only sees the bars up to then.
  assert.equal(regimeOn("SPY", bars, 50, bars[49]?.date ?? "")?.date, bars[49]?.date);
});

test("with SPY in a downtrend the short goes first and the long goes out at half size", async () => {
  const { ledger, result } = await scanWith("down");
  const up = await scanWith("up");
  assert.equal(result.regime?.trend, "down");
  assert.deepEqual(
    result.alerts.map((a) => ledger.proposal(a.proposalId)?.side),
    ["short", "long"],
  );
  const longDown = result.alerts.find((a) => ledger.proposal(a.proposalId)?.side === "long");
  const longUp = up.result.alerts.find((a) => up.ledger.proposal(a.proposalId)?.side === "long");
  assert.ok(longDown && longUp);
  assert.ok(longDown.shares <= Math.ceil(longUp.shares / 2), `${longDown.shares} vs ${longUp.shares}`);
  up.ledger.close();
  const text = result.alerts[0]?.text ?? "";
  assert.match(text, /MARKET \(Hank\): SPY downtrend: shorts first, longs cut/);
  assert.doesNotMatch(text, /NOT YET CHECKED:.*Hank/);
  assert.match(text, /NOT YET CHECKED:.*Ivan/, "no key, so no case against");
  ledger.close();
});

test("Ivan's case against goes on the alert and in the ledger, and never stops it", async () => {
  const { ledger, result } = await scanWith("up", {
    create: reply('{"verdict":"veto","case":"Up 15 days straight; the stop sits inside one normal day."}'),
  });
  assert.equal(result.alerts.length, 2, "advisory only: a veto from Ivan still sends");
  const text = result.alerts[0]?.text ?? "";
  assert.match(text, /CASE AGAINST \(Ivan, advisory\): would pass on it\. Up 15 days straight/);
  assert.doesNotMatch(text, /NOT YET CHECKED:.*Ivan/);
  const id = result.alerts[0]?.proposalId ?? "";
  assert.ok(ledger.verdicts(id).some((v) => v.by === "ivan" && /^veto: /.test(v.reason)));
  ledger.close();
});

test("a failed or garbled AI call leaves the alert as it was", async () => {
  const broken = async () => {
    throw new Error("network down");
  };
  const { ledger, result } = await scanWith("up", { create: broken });
  assert.equal(result.alerts.length, 2);
  assert.match(result.alerts[0]?.text ?? "", /NOT YET CHECKED:.*Ivan/);
  ledger.close();
  const garbled = await caseAgainst(
    {
      id: "x",
      runId: "r",
      recipeId: "r",
      agent: "rico",
      symbol: "X",
      side: "long",
      basedOn: "2024-01-02",
      entryLow: 10,
      entryHigh: 10.1,
      stop: 9,
      target1: 12,
      target2: 13,
      atr: 1,
      lastClose: 10,
      avgVolume: 1e7,
      score: 1,
      why: "w",
    },
    [],
    null,
    { apiKey: undefined, model: "claude-opus-5-5", create: reply("not json") },
  );
  assert.deepEqual(garbled, { verdict: "missing", case: "his answer was not readable" });
  assert.equal(
    caseLine({ verdict: "ok", case: "Nothing stands out." }),
    "CASE AGAINST (Ivan, advisory): nothing material. Nothing stands out.",
  );
});

test("Ivan runs at low effort, and a cut-off or unreadable answer is marked missing on the alert and in the ledger", async () => {
  const seen: Anthropic.MessageCreateParamsNonStreaming[] = [];
  const cut = await scanWith("up", {
    create: reply('{"verdict":"veto","case":"Up 15 da', "max_tokens", seen),
  });
  assert.equal(seen[0]?.output_config?.effort, "low", "a short JSON answer needs little thinking");
  assert.equal(cut.result.alerts.length, 2, "a missing verdict never stops an alert");
  const text = cut.result.alerts[0]?.text ?? "";
  assert.match(text, /CASE AGAINST \(Ivan, advisory\): no verdict this time \(his answer was cut off\)/);
  assert.doesNotMatch(text, /would pass on it/, "half an answer is not read as a veto");
  const id = cut.result.alerts[0]?.proposalId ?? "";
  assert.ok(
    cut.ledger.verdicts(id).some((v) => v.by === "ivan" && v.reason === "missing: his answer was cut off"),
    "the gap is in the ledger, not dropped",
  );
  assert.equal(cut.result.cases[0]?.verdict, "missing");
  cut.ledger.close();
  const bad = await scanWith("up", { create: reply('{"verdict":"maybe","case":"?"}') });
  const badId = bad.result.alerts[0]?.proposalId ?? "";
  assert.ok(bad.ledger.verdicts(badId).some((v) => v.reason === "missing: his answer was not readable"));
  bad.ledger.close();
  // The scorecard of Ivan's calls counts only ok, caution and veto.
  const { ivanScore } = await import("../src/report/ivan.ts");
  assert.deepEqual(
    ivanScore([], [{ proposalId: "x", by: "ivan", kind: "comment", reason: "missing: cut off" }]).map(
      (r) => r.trades,
    ),
    [0, 0, 0],
  );
});

test("the AI guard allows only a POST to the Messages endpoint", () => {
  assert.ok(checkAiRequest("https://api.anthropic.com/v1/messages", "POST"));
  for (const [url, method] of [
    ["https://api.anthropic.com/v1/messages", "GET"],
    ["https://api.anthropic.com/v1/files", "POST"],
    ["https://api.alpaca.markets/v2/account", "POST"],
    ["http://api.anthropic.com/v1/messages", "POST"],
  ] as const) {
    assert.throws(() => checkAiRequest(url, method), GuardError, `${method} ${url}`);
  }
});

test("the trend dial has a 2% buffer, puts the trend's side first, and offers options ideas only as unproven", async () => {
  const { optionsIdea, trendFirst, TREND_BUFFER } = await import("../src/risk/regime.ts");
  // 60 days flat at 100, then a dip to 99: under the average, but inside the buffer, so still up.
  const flat = series(61, (i) => (i < 60 ? 100 : 100 * (1 - TREND_BUFFER / 2)));
  assert.equal(regimeOn("SPY", flat, 50, "2099-01-01")?.trend, "up");
  const deep = series(61, (i) => (i < 60 ? 100 : 100 * (1 - TREND_BUFFER * 2)));
  assert.equal(regimeOn("SPY", deep, 50, "2099-01-01")?.trend, "down");
  const down = regimeOn("SPY", deep, 50, "2099-01-01");
  assert.ok(down);
  const ideas = [
    { side: "long" as const, n: 1 },
    { side: "short" as const, n: 2 },
    { side: "long" as const, n: 3 },
  ];
  assert.deepEqual(
    trendFirst(ideas, down).map((i) => i.n),
    [2, 1, 3],
  );
  const shortPlan = {
    side: "short" as const,
    entryLow: 50,
    entryHigh: 50.2,
    stop: 51,
    target1: 47,
    target2: 46,
  };
  assert.match(optionsIdea(shortPlan, down) ?? "", /UNPROVEN.*a put 30 to 45 days out/);
  assert.equal(optionsIdea({ ...shortPlan, target1: 49 }, down), null, "under 3R: no options idea");
  assert.equal(
    optionsIdea({ ...shortPlan, side: "long", stop: 49, target1: 53 }, down),
    null,
    "against the trend",
  );
});
