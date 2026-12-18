import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { test } from "node:test";
import { loadConfig, loadRecipes } from "../src/core/config.ts";
import type { Bar } from "../src/core/types.ts";
import { replay } from "../src/lab/backtest.ts";
import { summarize } from "../src/lab/stats.ts";

/**
 * The backtest snapshot check (AI_TEAM.md section 4, the free checks): every recipe in desk/recipes,
 * with the real desk/config/desk.json, replayed over a fixed set of MADE-UP price bars, must give the
 * same trades as the last time someone looked. A change to a setup, the Risk Desk, sizing, costs or
 * grading shows up here as a changed result, so it can't slip into a pull request unnoticed.
 *
 * Made up on purpose: the repository is public and real price data is licensed, so no real bars are
 * ever committed. The bars come from a fixed seed, so every run sees the same prices; a hash of them is
 * checked too, so a change to the bars themselves can't pass for a trading change.
 *
 * This says nothing about whether a strategy makes money: the bars are random walks with trends. It
 * only says the code still trades the way it did.
 *
 * After a deliberate change, refresh the saved results and commit them with the change:
 *   UPDATE_SNAPSHOT=1 node --disable-warning=ExperimentalWarning --test desk/test/backtestSnapshot.test.ts
 * The diff of desk/test/snapshot/backtest.json then shows exactly which results moved.
 */

const GOLDEN = new URL("./snapshot/backtest.json", import.meta.url);
const FROM = "2023-06-01";
const TO = "2024-12-31";

/** A small, fast, seeded random number generator (mulberry32): the same seed, the same numbers. */
function random(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Weekdays from 2022-01-03 to 2024-12-31: a year of warm-up before the test window. */
function weekdays(): string[] {
  const out: string[] = [];
  for (
    let d = new Date(Date.UTC(2022, 0, 3));
    d <= new Date(Date.UTC(2024, 11, 31));
    d.setUTCDate(d.getUTCDate() + 1)
  )
    if (d.getUTCDay() !== 0 && d.getUTCDay() !== 6) out.push(d.toISOString().slice(0, 10));
  return out;
}

/**
 * One made-up stock: a random walk whose drift changes every few months (up, down and sideways spells),
 * with volatility that comes and goes and an occasional overnight gap, so breakouts, breakdowns, stops
 * and targets all happen.
 */
function stock(seed: number, start: number, dates: readonly string[]): Bar[] {
  const rnd = random(seed);
  const gauss = () => Math.sqrt(-2 * Math.log(rnd() || 1e-9)) * Math.cos(2 * Math.PI * rnd());
  const bars: Bar[] = [];
  let close = start;
  let drift = 0;
  let vol = 0.018;
  for (let i = 0; i < dates.length; i++) {
    if (i % 63 === 0) drift = (rnd() - 0.45) * 0.004;
    if (i % 21 === 0) vol = 0.01 + rnd() * 0.025;
    const gap = rnd() < 0.03 ? gauss() * vol * 3 : 0;
    const open = close * (1 + gap + gauss() * vol * 0.3);
    const next = Math.max(1, open * (1 + drift + gauss() * vol));
    const high = Math.max(open, next) * (1 + rnd() * vol);
    const low = Math.min(open, next) * (1 - rnd() * vol);
    const volume = Math.round(2_000_000 + rnd() * 6_000_000);
    const r2 = (x: number) => Math.round(x * 100) / 100;
    bars.push({
      date: dates[i] ?? "",
      open: r2(open),
      high: r2(high),
      low: r2(low),
      close: r2(next),
      volume,
    });
    close = next;
  }
  return bars;
}

function snapshot(): { series: Map<string, Bar[]>; spy: Bar[]; hash: string } {
  const dates = weekdays();
  const series = new Map<string, Bar[]>();
  for (let i = 1; i <= 12; i++)
    series.set(`SYN${String(i).padStart(2, "0")}`, stock(1000 + i, 15 + i * 12, dates));
  const spy = stock(42, 400, dates);
  const hash = createHash("sha256")
    .update(JSON.stringify([...series.entries(), ["SPY", spy]]))
    .digest("hex")
    .slice(0, 16);
  return { series, spy, hash };
}

const round = (x: number | null, places: number) => (x === null ? null : Number(x.toFixed(places)));

function results() {
  const { series, spy, hash } = snapshot();
  const config = loadConfig();
  const recipes = loadRecipes().sort((a, b) => a.id.localeCompare(b.id));
  const byRecipe: Record<string, unknown> = {};
  for (const recipe of recipes) {
    const trades = replay(recipe, series, config, FROM, TO, spy);
    const worst = trades.map((t) => t.worst);
    const s = summarize(worst);
    const fingerprint = createHash("sha256")
      .update(
        JSON.stringify(
          trades.map((t) => [
            t.proposal.symbol,
            t.proposal.basedOn,
            t.proposal.side,
            t.shares,
            t.worst.status,
            round(t.worst.fill, 2),
            round(t.worst.exit, 2),
            round(t.worst.r, 3),
          ]),
        ),
      )
      .digest("hex")
      .slice(0, 16);
    byRecipe[`${recipe.name} (${recipe.id})`] = {
      ideas: trades.length,
      filled: s.filled,
      avgR: round(s.avgR, 3),
      totalR: round(s.totalR, 2),
      first: worst.map((o) => o.tradeDate).sort()[0] ?? null,
      last:
        worst
          .map((o) => o.tradeDate)
          .sort()
          .at(-1) ?? null,
      fingerprint,
    };
  }
  return { bars: hash, from: FROM, to: TO, recipes: byRecipe };
}

test("every recipe trades the made-up snapshot exactly as saved", () => {
  const now = results();
  if (process.env.UPDATE_SNAPSHOT === "1" || !existsSync(GOLDEN)) {
    writeFileSync(GOLDEN, `${JSON.stringify(now, null, 2)}\n`);
    if (process.env.UPDATE_SNAPSHOT !== "1")
      assert.fail("No saved snapshot results yet: wrote them. Commit desk/test/snapshot/backtest.json.");
    return;
  }
  const saved = JSON.parse(readFileSync(GOLDEN, "utf8")) as ReturnType<typeof results>;
  assert.equal(
    now.bars,
    saved.bars,
    "the made-up bars changed: the snapshot itself moved, not only the trading",
  );
  assert.deepEqual(
    now,
    saved,
    "A recipe now trades the snapshot differently. If the change is on purpose, refresh with " +
      "UPDATE_SNAPSHOT=1 node --disable-warning=ExperimentalWarning --test desk/test/backtestSnapshot.test.ts " +
      "and commit desk/test/snapshot/backtest.json, so the pull request shows what moved.",
  );
});

test("the snapshot trades: every recipe is in it, and most of them take trades", () => {
  const now = results();
  const rows = Object.values(now.recipes) as { filled: number }[];
  assert.equal(rows.length, loadRecipes().length);
  assert.ok(
    rows.filter((r) => r.filled > 0).length >= Math.ceil(rows.length / 2),
    "a snapshot where most recipes never trade would check nothing",
  );
});
