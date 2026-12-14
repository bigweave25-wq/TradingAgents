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
function reply(text: string): (p: Anthropic.MessageCreateParamsNonStreaming) => Promise<Anthropic.Message> {
  return async () =>
    ({
      id: "msg",
      type: "message",
      role: "assistant",
      model: "claude-opus-5-5",
      stop_reason: "end_turn",
      content: [{ type: "text", text, citations: null }],
    }) as unknown as Anthropic.Message;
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
  assert.match(regimeVeto("long", r) ?? "", /under its 50-day average/);
  assert.equal(regimeVeto("short", r), null);
  assert.equal(regimeOn("SPY", bars.slice(0, 10), 50, "2099-01-01"), null, "too little history");
  // As of an earlier date it only sees the bars up to then.
  assert.equal(regimeOn("SPY", bars, 50, bars[49]?.date ?? "")?.date, bars[49]?.date);
});

test("with SPY under its average the scan vetoes the long as Hank and still alerts the short", async () => {
  const { ledger, result } = await scanWith("down");
  assert.equal(result.regime?.trend, "down");
  assert.deepEqual(
    result.alerts.map((a) => ledger.proposal(a.proposalId)?.side),
    ["short"],
  );
  const long = result.vetoed.find((v) => v.proposal.side === "long");
  assert.ok(long);
  assert.ok(ledger.verdicts(long.proposal.id).some((v) => v.by === "hank" && v.kind === "veto"));
  const text = result.alerts[0]?.text ?? "";
  assert.match(text, /MARKET \(Hank\): SPY is below its 50-day average/);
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
  assert.equal(garbled, null);
  assert.equal(
    caseLine({ verdict: "ok", case: "Nothing stands out." }),
    "CASE AGAINST (Ivan, advisory): nothing material. Nothing stands out.",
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
