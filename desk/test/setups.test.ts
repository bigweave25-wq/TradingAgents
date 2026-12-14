import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ricoPropose } from "../src/agents/rico.ts";
import { loadConfig, loadRecipes, recipeId } from "../src/core/config.ts";
import { runSetup } from "../src/engine/setups.ts";
import { GENES, recipe, series } from "./helpers.ts";

test("an uptrend near its high gives a long plan with 2R and 3R targets from the far end", () => {
  const bars = series(80, (i) => 50 + i * 0.5);
  const idea = runSetup("UP", bars, recipe("long"));
  assert.ok(idea);
  const last = bars.at(-1);
  assert.ok(last && idea.entryLow > last.high);
  const risk = idea.entryHigh - idea.stop;
  assert.ok(Math.abs(idea.target1 - idea.entryHigh - 2 * risk) < 0.02);
  assert.ok(Math.abs(idea.target2 - idea.entryHigh - 3 * risk) < 0.02);
  assert.equal(idea.basedOn, last?.date);
});

test("a downtrend gives a short; flat, short or cheap series give nothing", () => {
  const short = recipe("short", { side: "short" });
  const idea = runSetup(
    "DN",
    series(80, (i) => 100 - i * 0.5),
    short,
  );
  assert.equal(idea?.side, "short");
  assert.ok(idea && idea.stop > idea.entryHigh && idea.target1 < idea.entryLow);
  assert.equal(
    runSetup(
      "F",
      series(80, () => 50),
      recipe("long"),
    ),
    null,
  );
  assert.equal(
    runSetup(
      "S",
      series(30, (i) => 50 + i),
      recipe("long"),
    ),
    null,
  );
  assert.equal(
    runSetup(
      "C",
      series(80, (i) => 1 + i * 0.01),
      recipe("long"),
    ),
    null,
  );
  assert.equal(
    runSetup(
      "UP",
      series(80, (i) => 50 + i * 0.5),
      short,
    ),
    null,
  );
});

test("Rico proposes from champions and challengers, strongest first, never from retired recipes", () => {
  const bars = new Map([
    ["A", series(80, (i) => 50 + i * 0.5)],
    ["B", series(80, (i) => 50 + i * 0.3)],
  ]);
  const ideas = ricoPropose(bars, [
    recipe("champ"),
    recipe("chal", { stopAtr: 0.5 }, "challenger"),
    recipe("old", {}, "retired"),
  ]);
  assert.equal(ideas.length, 4);
  assert.ok(ideas.every((i) => !i.recipeId.startsWith("old@")));
  for (let i = 1; i < ideas.length; i++) assert.ok((ideas[i - 1]?.score ?? 0) >= (ideas[i]?.score ?? 0));
});

test("a recipe's id changes with any gene, and not with gene order", () => {
  const id = recipeId("r", GENES);
  assert.equal(recipeId("r", { ...GENES }), id);
  assert.notEqual(recipeId("r", { ...GENES, stopAtr: 0.5 }), id);
  const reordered = Object.fromEntries(Object.entries(GENES).reverse()) as typeof GENES;
  assert.equal(recipeId("r", reordered), id);
});

test("the repository's config and recipes load and agree with the blueprint's limits", () => {
  const config = loadConfig();
  assert.equal(config.risk.riskPerTradePct, 0.5);
  assert.equal(config.risk.dailyStopPct, 1.5);
  assert.equal(config.risk.weeklyStopPct, 3);
  // The blueprint said 3; Ryan raised it to 5 on 2026-12-14 (changelog).
  assert.equal(config.risk.maxAlertsPerDay, 5);
  assert.equal(config.risk.drawdownHaltPct, 8);
  const recipes = loadRecipes();
  assert.ok(recipes.some((r) => r.status === "champion"));
  for (const r of recipes)
    assert.ok(r.genes.target1R >= config.risk.minRewardRisk, `${r.name} target 1 under the minimum`);
});

test("an open-anchored recipe draws its levels from the close in ATRs and marks the plan", () => {
  const bars = series(80, (i) => 50 + i * 0.5);
  const base = recipe("long");
  const genes = { ...base.genes, entryBufferAtr: 0, entryRangeAtr: 0, stopAtr: 1, target1R: 2, target2R: 2 };
  const idea = runSetup("UP", bars, { ...base, genes: { ...genes, anchor: "open" as const } });
  const last = bars.at(-1);
  assert.ok(idea && last);
  assert.equal(idea.anchor, "open");
  assert.equal(idea.entryLow, idea.entryHigh);
  assert.ok(Math.abs(idea.entryLow - last.close) < 0.01);
  assert.ok(Math.abs(idea.entryLow - idea.stop - idea.atr) < 0.02);
  assert.ok(Math.abs(idea.target1 - idea.entryLow - 2 * idea.atr) < 0.03);
  assert.equal(runSetup("UP", bars, { ...base, genes })?.anchor, undefined);
});

test("open-anchored recipes load as challengers and are refused as champions", () => {
  const open = loadRecipes().filter((r) => r.genes.anchor === "open");
  assert.equal(open.length, 2);
  assert.ok(open.every((r) => r.status === "challenger"));
  const dir = mkdtempSync(join(tmpdir(), "recipes-"));
  const { id: _id, ...champion } = { ...open[0], status: "champion" };
  writeFileSync(join(dir, "x.json"), JSON.stringify(champion));
  assert.throws(() => loadRecipes(dir), /challenger only/);
});
