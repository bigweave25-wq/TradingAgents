import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { DeskConfig, Genes, Recipe } from "./types.ts";

export const DESK_ROOT = resolve(import.meta.dirname, "..", "..");

export class ConfigError extends Error {}

const GENE_NUMBERS: (keyof Genes)[] = [
  "trendFast",
  "trendSlow",
  "breakoutLookback",
  "nearExtremePct",
  "atrPeriod",
  "entryBufferAtr",
  "entryRangeAtr",
  "stopAtr",
  "target1R",
  "target2R",
  "minPrice",
  "minAvgVolume",
];

/** A recipe's id: its name and a short hash of its genes, so any changed gene is a new recipe. */
export function recipeId(name: string, genes: Genes): string {
  const canonical = JSON.stringify(
    Object.fromEntries(Object.entries(genes).sort(([a], [b]) => a.localeCompare(b))),
  );
  return `${name}@${createHash("sha256").update(canonical).digest("hex").slice(0, 8)}`;
}

function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new ConfigError(`could not read ${path}: ${(error as Error).message}`);
  }
}

export function loadConfig(path = join(DESK_ROOT, "config", "desk.json")): DeskConfig {
  const config = readJson(path) as DeskConfig & { timezoneLabel?: string };
  const fail = (what: string) => {
    throw new ConfigError(`${path}: ${what}`);
  };
  if (!Array.isArray(config.watchlist) || config.watchlist.length === 0)
    fail('"watchlist" needs at least one symbol');
  if (!(config.account?.size > 0)) fail('"account.size" must be a positive number');
  if (!/^\d{2}:\d{2}$/.test(config.outBy ?? "")) fail('"outBy" must look like "13:45"');
  for (const [key, value] of Object.entries(config.risk ?? {})) {
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0)
      fail(`risk.${key} must be a number`);
  }
  const ex = config.execution;
  if (ex !== undefined) {
    if (!["risk", "shares", "dollars"].includes(ex.sizing))
      fail('"execution.sizing" must be risk, shares or dollars');
    if (ex.sizing === "shares" && !(Number.isInteger(ex.shares) && (ex.shares ?? 0) > 0))
      fail('"execution.shares" must be a whole number above 0');
    if (ex.sizing === "dollars" && !((ex.dollars ?? 0) > 0)) fail('"execution.dollars" must be above 0');
    if (!(Number.isInteger(ex.gateTrades) && ex.gateTrades > 0))
      fail('"execution.gateTrades" must be a whole number above 0');
  }
  const minFee = config.costs?.commissionMinPerOrder;
  if (minFee !== undefined && !(typeof minFee === "number" && Number.isFinite(minFee) && minFee >= 0))
    fail('"costs.commissionMinPerOrder" must be zero or more (dollars per order)');
  if (config.shorts !== undefined) {
    if (typeof config.shorts.enabled !== "boolean") fail('"shorts.enabled" must be true or false');
    const min = config.shorts.minAccount;
    if (min !== undefined && !(typeof min === "number" && Number.isFinite(min) && min >= 0))
      fail('"shorts.minAccount" must be zero or more');
  }
  if (config.quant !== undefined) {
    const q = config.quant;
    if (typeof q.enabled !== "boolean") fail('"quant.enabled" must be true or false');
    if (typeof q.alerts !== "boolean") fail('"quant.alerts" must be true or false');
    if (typeof q.picksPath !== "string" || !q.picksPath.trim().endsWith(".json"))
      fail('"quant.picksPath" must be the path of the picks file, ending in .json');
    if (!(Number.isInteger(q.maxPerDay) && q.maxPerDay >= 0 && q.maxPerDay <= 10))
      fail('"quant.maxPerDay" must be a whole number from 0 to 10');
  }
  if (config.autoTake !== undefined && typeof config.autoTake.enabled !== "boolean")
    fail('"autoTake.enabled" must be true or false');
  if (config.moodGate !== undefined && typeof config.moodGate.enabled !== "boolean")
    fail('"moodGate.enabled" must be true or false');
  if (config.scoreboard !== undefined) {
    const b = config.scoreboard;
    if (typeof b.enabled !== "boolean") fail('"scoreboard.enabled" must be true or false');
    if (b.shadow !== true)
      fail(
        '"scoreboard.shadow" must be true: the scoreboard only ranks and reports, and the mode that changes sizes is not built',
      );
  }
  if (config.regime !== undefined) {
    if (!/^[A-Za-z.]+$/.test(config.regime.symbol ?? "")) fail('"regime.symbol" must be a ticker');
    if (!(Number.isInteger(config.regime.days) && config.regime.days >= 20))
      fail('"regime.days" must be a whole number of at least 20');
  }
  if (config.caseAgainst !== undefined && !/^claude-[a-z0-9-]+$/.test(config.caseAgainst.model ?? ""))
    fail('"caseAgainst.model" must be a Claude model id');
  if (config.ai !== undefined) {
    const ai = config.ai;
    if (!/^claude-[a-z0-9-]+$/.test(ai.model ?? "")) fail('"ai.model" must be a Claude model id');
    if (!(ai.monthlyBudgetUsd >= 0)) fail('"ai.monthlyBudgetUsd" must be zero or more');
    if (ai.dailyBudgetUsd !== undefined && !(ai.dailyBudgetUsd >= 0))
      fail('"ai.dailyBudgetUsd" must be zero or more');
    if (!(ai.prices?.inputPerMTok >= 0) || !(ai.prices?.outputPerMTok >= 0))
      fail('"ai.prices" needs inputPerMTok and outputPerMTok in dollars');
    if (ai.swarm !== undefined) {
      const w = ai.swarm;
      if (typeof w.enabled !== "boolean") fail('"ai.swarm.enabled" must be true or false');
      if (!(w.monthlyBudgetUsd >= 0)) fail('"ai.swarm.monthlyBudgetUsd" must be zero or more');
      if (!(Number.isInteger(w.rulesPerNight) && w.rulesPerNight >= 1 && w.rulesPerNight <= 20))
        fail('"ai.swarm.rulesPerNight" must be a whole number from 1 to 20');
    }
  }
  if (
    config.filings !== undefined &&
    !(config.filings.lookbackDays >= 1 && config.filings.lookbackDays <= 30)
  )
    fail('"filings.lookbackDays" must be 1 to 30');
  const positive = (obj: object | undefined, name: string) => {
    for (const [key, value] of Object.entries(obj ?? {}))
      if (typeof value !== "number" || !Number.isFinite(value) || value < 0)
        fail(`${name}.${key} must be a number`);
  };
  const { preMarketStart, digestAt, ...intradayNumbers } = config.intraday ?? {};
  positive(intradayNumbers, "intraday");
  const intradayAlerts = config.intraday?.maxAlertsPerDay;
  if (intradayAlerts !== undefined && !Number.isInteger(intradayAlerts))
    fail('"intraday.maxAlertsPerDay" must be a whole number');
  if (intradayAlerts !== undefined && intradayAlerts > (config.risk?.maxAlertsPerDay ?? 0))
    fail(
      '"intraday.maxAlertsPerDay" must not be above "risk.maxAlertsPerDay": it is the intraday share of the daily budget',
    );
  for (const [name, value] of [
    ["preMarketStart", preMarketStart],
    ["digestAt", digestAt],
  ] as const)
    if (value !== undefined && !/^([01]\d|2[0-3]):[0-5]\d$/.test(String(value)))
      fail(`"intraday.${name}" must be a time like "06:00"`);
  positive(config.moonshot, "moonshot");
  if (config.moonshot && config.moonshot.riskPerTradePct > (config.risk?.riskPerTradePct ?? 0))
    fail('"moonshot.riskPerTradePct" must not be above "risk.riskPerTradePct": moonshots stay small');
  if (config.universe !== undefined) {
    if (typeof config.universe.allStocks !== "boolean") fail('"universe.allStocks" must be true or false');
    if (!(Number.isInteger(config.universe.maxSymbols) && config.universe.maxSymbols > 0))
      fail('"universe.maxSymbols" must be a whole number above 0');
    const range = config.universe.minRangePct;
    if (range !== undefined && !(typeof range === "number" && range >= 0 && range <= 5))
      fail('"universe.minRangePct" must be a number from 0 to 5');
  }
  if (config.crypto !== undefined) {
    const c = config.crypto;
    if (!Array.isArray(c.symbols) || !c.symbols.every((s) => /^[A-Za-z0-9]+\/[A-Za-z]+$/.test(s)))
      fail('"crypto.symbols" must be pairs like "BTC/USD"');
    if (!(c.riskPerTradePct > 0) || c.riskPerTradePct > (config.risk?.riskPerTradePct ?? 0))
      fail('"crypto.riskPerTradePct" must be above 0 and not above "risk.riskPerTradePct"');
    if (!(Number.isInteger(c.maxPerDay) && c.maxPerDay >= 0))
      fail('"crypto.maxPerDay" must be a whole number');
    c.symbols = c.symbols.map((s) => s.toUpperCase());
  }
  if (config.futures !== undefined) {
    const f = config.futures;
    const symbols = Object.keys(f.standIns ?? {});
    if (symbols.length === 0 || !symbols.every((s) => /^[A-Z]{1,5}$/.test(s)))
      fail('"futures.standIns" must map ETF tickers to what they stand in for');
    if (!(f.riskPerTradePct > 0) || f.riskPerTradePct > (config.risk?.riskPerTradePct ?? 0))
      fail('"futures.riskPerTradePct" must be above 0 and not above "risk.riskPerTradePct"');
    if (!(Number.isInteger(f.maxPerDay) && f.maxPerDay >= 0))
      fail('"futures.maxPerDay" must be a whole number');
  }
  if (config.protections !== undefined) {
    const p = config.protections;
    if (!(Number.isInteger(p.cooldownDays) && p.cooldownDays >= 0))
      fail('"protections.cooldownDays" must be a whole number');
    if (!(Number.isInteger(p.streakPause) && p.streakPause >= 0))
      fail('"protections.streakPause" must be a whole number');
  }
  config.watchlist = config.watchlist.map((s) => s.toUpperCase());
  return config;
}

export function loadRecipes(dir = join(DESK_ROOT, "recipes")): Recipe[] {
  const recipes: Recipe[] = [];
  for (const file of readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .sort()) {
    const path = join(dir, file);
    const raw = readJson(path) as Omit<Recipe, "id">;
    const fail = (what: string) => {
      throw new ConfigError(`${path}: ${what}`);
    };
    if (!/^[a-z0-9-]+$/.test(raw.name ?? "")) fail('"name" must be lowercase letters, digits and hyphens');
    if (!["champion", "challenger", "retired"].includes(raw.status))
      fail('"status" must be champion, challenger or retired');
    if (!raw.genes || !["long", "short"].includes(raw.genes.side)) fail('"genes.side" must be long or short');
    for (const key of GENE_NUMBERS) {
      const value = raw.genes[key];
      if (typeof value !== "number" || !Number.isFinite(value) || value < 0)
        fail(`genes.${key} must be a number`);
    }
    if (raw.genes.target2R < raw.genes.target1R) fail("genes.target2R must be at least target1R");
    const anchor = raw.genes.anchor;
    if (anchor !== undefined && anchor !== "range" && anchor !== "open")
      fail('"genes.anchor" must be range or open');
    if (anchor === "open" && raw.status === "champion")
      fail('"genes.anchor": "open" runs as a challenger only: alerts quote a price range, not "at the open"');
    const hold = raw.genes.holdDays;
    if (hold !== undefined && !(Number.isInteger(hold) && hold >= 1 && hold <= 10))
      fail('"genes.holdDays" must be a whole number from 1 to 10');
    if ((hold ?? 1) > 1 && raw.status === "champion")
      fail('"genes.holdDays" above 1 runs as a challenger only: alerts and tickets are day trades for now');
    recipes.push({ ...raw, id: recipeId(raw.name, raw.genes) });
  }
  const names = new Set<string>();
  for (const r of recipes) {
    if (names.has(r.name)) throw new ConfigError(`two recipes are named "${r.name}"`);
    names.add(r.name);
  }
  return recipes;
}
