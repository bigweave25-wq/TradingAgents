import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { DAILY_CAP_USD } from "../../scripts/ai-spend.ts";
import { DEFAULT_EXECUTION } from "../src/exec/ticket.ts";
import { FREEZE_DEFAULT_DAYS } from "../src/flow/freeze.ts";
import { gradeFor, MIN_GRADED } from "../src/flow/record.ts";

/**
 * The desk's limits, held at the numbers in force. The other tests check that the desk obeys a limit; this
 * one checks that the limit itself hasn't moved. Only Ryan changes one: when he does, change desk.json and
 * the number here in the same pull request, so the diff shows both. The broker bridge's limits are held the
 * same way in desk/broker/tests/test_limits.py.
 */
const LIMITS: Record<string, unknown> = {
  // Risk on every idea.
  "risk.riskPerTradePct": 0.5,
  "risk.dailyStopPct": 1.5,
  "risk.weeklyStopPct": 3,
  "risk.drawdownHaltPct": 8,
  "risk.maxLossesPerDay": 2,
  "risk.maxPositionPct": 25,
  "risk.minRewardRisk": 2,
  "risk.minRewardToCost": 2,
  "risk.minStopPct": 0.3,
  // How many, and how big a stock.
  "risk.maxAlertsPerDay": 5,
  "risk.maxOpenTrades": 2,
  "risk.maxOpenDayTrades": 2,
  "risk.minPrice": 5,
  "risk.minAvgVolume": 1_000_000,
  // The smaller markets.
  "crypto.riskPerTradePct": 0.25,
  "crypto.maxPerDay": 2,
  "futures.riskPerTradePct": 0.25,
  "futures.maxPerDay": 2,
  "moonshot.riskPerTradePct": 0.25,
  "moonshot.maxPerDay": 1,
  "quant.maxPerDay": 3,
  // Time out after losses.
  "protections.cooldownDays": 3,
  "protections.streakPause": 4,
  // Graded paper trades before real money.
  "execution.gateTrades": 50,
  // AI spending.
  "ai.monthlyBudgetUsd": 500,
  "ai.dailyBudgetUsd": 20,
  "ai.swarm.monthlyBudgetUsd": 40,
  // The feature freeze.
  "freeze.since": "2026-12-17",
  "freeze.onTimeDays": 20,
  // Switches that stay off until Ryan turns them on.
  "shorts.enabled": false,
  "ai.swarm.enabled": false,
  "autoTake.enabled": false,
  "quant.alerts": false,
};

const CONFIG_URL = new URL("../config/desk.json", import.meta.url);

/** The value at a dotted path, or undefined when any part of it is missing. */
function at(config: unknown, path: string): unknown {
  let value = config;
  for (const key of path.split(".")) {
    if (typeof value !== "object" || value === null) return undefined;
    value = (value as Record<string, unknown>)[key];
  }
  return value;
}

for (const [path, limit] of Object.entries(LIMITS)) {
  test(`desk.json keeps ${path} at ${limit}`, () => {
    const now = at(JSON.parse(readFileSync(CONFIG_URL, "utf8")), path);
    assert.equal(now, limit, `${path} is ${now}, not ${limit}: only Ryan changes this limit`);
  });
}

test("the limits kept in code hold too", () => {
  // TradingAgents' half of the $100-a-day cap: $50 here + $50 in betting-desk = $100 a day combined.
  assert.equal(DAILY_CAP_USD, 50, "all TradingAgents AI workflows together, a day");
  assert.equal(DEFAULT_EXECUTION.gateTrades, 50, "the money gate when desk.json doesn't say");
  assert.equal(FREEZE_DEFAULT_DAYS, 20);
  // The one alert past the daily 5 needs 20 graded trades averaging +0.3R.
  assert.equal(MIN_GRADED, 20);
  assert.equal(gradeFor(0.3), "A");
  assert.notEqual(gradeFor(0.29), "A");
});
