import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { arxivLeads, githubLeads, scout, scoutText } from "../src/agents/scout.ts";
import { Ledger } from "../src/core/db.ts";
import { checkScoutRequest, GuardError } from "../src/core/guard.ts";
import type { Bar } from "../src/core/types.ts";
import { onProbation, PROBATION, probations } from "../src/flow/probation.ts";
import { shiftDays } from "../src/lab/backtest.ts";
import {
  beats,
  holdoutDsr,
  LEAGUE,
  type LeagueChange,
  type LeagueRow,
  lastLeagueTable,
  leagueChanges,
  leagueRecipes,
  promote,
  runLeague,
} from "../src/lab/league.ts";
import { monteCarlo, synthetic } from "../src/lab/montecarlo.ts";
import { seeded } from "../src/lab/stats.ts";
import { leagueHtml } from "../src/report/league.ts";
import { CONFIG, recipe, series } from "./helpers.ts";

function market(): Map<string, Bar[]> {
  const wave = (base: number, slope: number) => (i: number) => base + i * slope + Math.sin(i / 3) * 2;
  return new Map([
    ["UP1", series(400, wave(50, 0.2), "2022-01-03")],
    ["UP2", series(400, wave(80, 0.25), "2022-01-03")],
  ]);
}

const IDEA_BASE = {
  runId: "r",
  agent: "rico",
  entryLow: 10,
  entryHigh: 10.2,
  stop: 9.5,
  target1: 11.5,
  target2: 12,
  atr: 1,
  lastClose: 10,
  avgVolume: 1e7,
  score: 1,
  why: "w",
} as const;

test("a synthetic history keeps the dates and each day's shape, from the real start", () => {
  const bars = market().get("UP1") ?? [];
  const fake = synthetic(bars, seeded(3));
  assert.equal(fake.length, bars.length);
  assert.deepEqual(
    fake.map((b) => b.date),
    bars.map((b) => b.date),
  );
  assert.deepEqual(fake[0], bars[0]);
  for (const b of fake)
    assert.ok(b.low <= Math.min(b.open, b.close) + 1e-9 && b.high >= Math.max(b.open, b.close) - 1e-9);
  assert.notDeepEqual(fake, bars, "reshuffled");
  assert.deepEqual(synthetic(bars, seeded(3)), fake, "same seed, same history");
});

test("Monte Carlo scores a recipe across many synthetic histories", () => {
  const mc = monteCarlo(recipe("long"), market(), CONFIG, "2022-06-01", "2023-06-30", 12, 5);
  assert.equal(mc.runs, 12);
  assert.ok(mc.runAvgR.length > 0);
  assert.ok(mc.positiveShare !== null && mc.positiveShare >= 0 && mc.positiveShare <= 1);
  assert.ok((mc.p10AvgR ?? 0) <= (mc.medianAvgR ?? 0));
});

test("the league breeds capped variants, logs every test, and keeps its calls in the ledger", () => {
  const ledger = new Ledger(":memory:");
  const base = [recipe("long"), recipe("long-tight", { stopAtr: 0.5 }, "challenger")];
  const opts = {
    base,
    ledger,
    series: market(),
    regimeBars: null,
    config: CONFIG,
    from: "2022-06-01",
    to: "2023-06-30",
  };
  const { table, changes } = runLeague({ ...opts, now: new Date("2023-07-01T10:00:00Z") });
  const added = changes.filter((c) => c.action === "added");
  assert.equal(added.length, LEAGUE.newVariantsPerRun, "two new variants from the one champion");
  assert.ok(added.every((c) => /bred from long: one setting nudged/.test(c.reason)));
  assert.equal(table.variantsEver, 2);
  assert.equal(table.rows.length, 4, "the two files and two variants, all tested");
  assert.equal(ledger.trials().filter((t) => t.kind === "league").length, 4, "every test is logged");
  const recipes = leagueRecipes(base, ledger);
  assert.equal(recipes.length, 4);
  assert.equal(recipes.filter((r) => r.status === "champion").length, 1, "still one champion a side");
  assert.deepEqual(lastLeagueTable(ledger)?.rows.length, 4);
  assert.ok(leagueChanges(ledger).length >= 2);
  const html = leagueHtml({ table, changes: leagueChanges(ledger), scout: null, changelog: [] });
  assert.match(html, /<title>Desk strategy league<\/title>/);
  assert.match(html, /long-v1/);
});

test("a challenger is promoted only on a clear hold-out margin, and a file marked retired stays retired", () => {
  const ledger = new Ledger(":memory:");
  const champ = recipe("champ", { stopAtr: 3, target1R: 4, target2R: 6 });
  const good = recipe("good", {}, "challenger");
  const off = recipe("off", { stopAtr: 0.75 }, "retired");
  const { changes } = runLeague({
    base: [champ, good, off],
    ledger,
    series: market(),
    regimeBars: null,
    config: CONFIG,
    from: "2022-06-01",
    to: "2023-06-30",
    seed: 99,
  });
  const promoted = changes.find((c) => c.action === "promoted");
  const now = leagueRecipes([champ, good, off], ledger);
  if (promoted) {
    const row = lastLeagueTable(ledger)?.rows.find((x) => x.recipeId === promoted.recipeId);
    assert.ok((row?.holdout.dsr ?? 0) >= LEAGUE.promoteDsr, "promotion clears the luck bar");
    assert.equal(now.find((r) => r.id === promoted.recipeId)?.status, "champion");
    assert.equal(now.find((r) => r.id === champ.id)?.status, "challenger");
    assert.ok(changes.some((c) => c.action === "demoted" && c.recipeId === champ.id));
  }
  assert.equal(now.filter((r) => r.status === "champion" && r.genes.side === "long").length, 1);
  assert.equal(now.find((r) => r.id === off.id)?.status, "retired");
});

test("a forward record retires a challenger only once it covers five days", () => {
  const forwardCalls = (days: number) => {
    const ledger = new Ledger(":memory:");
    const weak = recipe("weak", {}, "challenger");
    for (let i = 0; i < 30; i++) {
      const date = shiftDays("2023-07-03", i % days);
      const symbol = `A${i}`;
      const id = `${date}:${symbol}:${weak.id}`;
      ledger.addProposal(
        { ...IDEA_BASE, id, recipeId: weak.id, symbol, side: weak.genes.side, basedOn: date },
        10,
        "shadow",
      );
      ledger.saveOutcome({
        proposalId: id,
        order: "worst",
        tradeDate: date,
        status: "stop",
        fill: 10,
        exit: 9.5,
        r: -0.5,
        pnl: -5,
      });
    }
    const { changes } = runLeague({
      base: [recipe("champ"), weak],
      ledger,
      series: market(),
      regimeBars: null,
      config: CONFIG,
      from: "2023-01-01",
      to: "2023-06-30",
    });
    return changes.filter((c) => c.recipeId === weak.id && /forward record/.test(c.reason));
  };
  assert.deepEqual(forwardCalls(1), [], "thirty losing ideas from one bad day");
  const [retired] = forwardCalls(5);
  assert.equal(retired?.action, "retired");
  assert.match(retired?.reason ?? "", /over 30 ideas on 5 days/);
});

test("the hold-out luck bar gets harder as more variants are tried on the same months", () => {
  const rs = Array.from({ length: 40 }, (_, i) => (i % 3 === 0 ? -1 : 0.8));
  const one = holdoutDsr(rs, 1) ?? 0;
  const many = holdoutDsr(rs, 40) ?? 0;
  assert.ok(one > many, `${one} vs ${many}`);
  assert.equal(holdoutDsr([0.5, 0.5], 5), null, "too few trades to judge");
});

test("the variant caps hold over many rounds", () => {
  const ledger = new Ledger(":memory:");
  const base = [recipe("long")];
  for (let k = 0; k < 8; k++)
    runLeague({
      base,
      ledger,
      series: market(),
      regimeBars: null,
      config: CONFIG,
      from: "2023-01-01",
      to: "2023-06-30",
    });
  const all = leagueRecipes(base, ledger);
  assert.ok(all.filter((r) => r.status === "challenger").length <= LEAGUE.maxActiveChallengers);
  assert.ok((lastLeagueTable(ledger)?.variantsEver ?? 0) <= LEAGUE.maxVariantsEver);
});

test("the scout may only read the two search endpoints", () => {
  checkScoutRequest("https://api.github.com/search/repositories?q=x");
  checkScoutRequest("https://export.arxiv.org/api/query?search_query=x");
  for (const [url, method] of [
    ["https://api.github.com/repos/a/b/pulls", "GET"],
    ["https://api.github.com/search/repositories?q=x", "POST"],
    ["https://example.com/api/query", "GET"],
    ["http://export.arxiv.org/api/query", "GET"],
  ] as const)
    assert.throws(() => checkScoutRequest(url, method), GuardError);
});

test("the scout lists new leads once and never adds anything", async () => {
  const repo = (n: string) => ({
    full_name: n,
    html_url: `https://github.com/${n}`,
    description: "A backtester",
    stargazers_count: 1200,
  });
  const atom = `<feed><entry><id>http://arxiv.org/abs/2612.00001v1</id><published>2026-12-10T00:00:00Z</published><title>Walk-forward  tests</title><summary>We test.</summary></entry></feed>`;
  const fetcher = async (url: string) => {
    checkScoutRequest(url);
    return url.includes("github")
      ? new Response(JSON.stringify({ items: [repo("a/one"), repo("b/two")] }))
      : new Response(atom);
  };
  assert.equal((await githubLeads(fetcher)).length, 6, "two per search, three searches");
  const papers = await arxivLeads(fetcher);
  assert.deepEqual(papers[0], {
    source: "arxiv",
    title: "Walk-forward tests",
    url: "https://arxiv.org/abs/2612.00001v1",
    summary: "We test.",
    note: "2026-12-10",
  });
  const ledger = new Ledger(":memory:");
  const first = await scout(ledger, { fetcher });
  assert.equal(first.leads.length, 3, "duplicates across searches listed once");
  assert.equal((await scout(ledger, { fetcher })).leads.length, 0, "already seen");
  assert.match(scoutText(first.leads), /Nothing is added to the desk unless you say so/);
  assert.match(scoutText([]), /nothing new/);
  const broken = await scout(new Ledger(":memory:"), {
    fetcher: async () => new Response("no", { status: 503 }),
  });
  assert.equal(broken.errors.length, 2);
});

const row = (over: Partial<LeagueRow> & Pick<LeagueRow, "recipeId" | "name" | "status">): LeagueRow => ({
  side: "long",
  holdout: { trades: 60, avgR: 0.05, dsr: 0.5, tooGood: null },
  mc: { medianAvgR: 0.02, positiveShare: 0.6, p10AvgR: -0.05 },
  forward: { graded: 25, avgR: 0.05, floor: -0.1 },
  ...over,
});

test("a backtest alone never makes a champion: promotion needs a forward record of its own", () => {
  const champ = row({ recipeId: "c", name: "champ", status: "champion" });
  // Wins every backtest test by a mile.
  const strong = {
    holdout: { trades: 80, avgR: 0.5, dsr: 0.99, tooGood: null },
    mc: { medianAvgR: 0.4, positiveShare: 0.95, p10AvgR: 0.2 },
  };
  const noForward = row({
    recipeId: "a",
    name: "a",
    status: "challenger",
    ...strong,
    forward: { graded: 0, avgR: null, floor: null },
  });
  assert.equal(beats(noForward, champ), false, "no forward ideas yet");
  const few = row({
    recipeId: "b",
    name: "b",
    status: "challenger",
    ...strong,
    forward: { graded: LEAGUE.forwardMin - 1, avgR: 0.4, floor: 0.1 },
  });
  assert.equal(beats(few, champ), false, "too few forward ideas");
  const worse = row({
    recipeId: "d",
    name: "d",
    status: "challenger",
    ...strong,
    forward: { graded: 30, avgR: 0.04, floor: 0.01 },
  });
  assert.equal(beats(worse, champ), false, "forward average below the champion's");
  const lucky = row({
    recipeId: "e",
    name: "e",
    status: "challenger",
    ...strong,
    forward: { graded: 30, avgR: 0.3, floor: -0.02 },
  });
  assert.equal(beats(lucky, champ), false, "its cautious floor must clear zero");
  const earned = row({
    recipeId: "f",
    name: "f",
    status: "challenger",
    ...strong,
    forward: { graded: 30, avgR: 0.3, floor: 0.08 },
  });
  assert.equal(beats(earned, champ), true);
});

test("every promoted winner starts on probation at half size, and the change says so", () => {
  const ledger = new Ledger(":memory:");
  const champR = recipe("champ-p");
  const winR = recipe("winner-p", { stopAtr: 1.25 }, "challenger");
  const champ = row({ recipeId: champR.id, name: champR.name, status: "champion" });
  const winner = row({
    recipeId: winR.id,
    name: winR.name,
    status: "challenger",
    forward: { graded: 24, avgR: 0.3, floor: 0.05 },
  });
  const status: Record<string, LeagueRow["status"]> = {};
  const changes: LeagueChange[] = [];
  promote({
    ledger,
    status,
    winner,
    champ,
    byId: new Map([
      [champR.id, champR],
      [winR.id, winR],
    ]),
    log: (r, action, reason) => changes.push({ at: "", recipeId: r.id, name: r.name, action, reason }),
    now: new Date("2024-07-01T00:00:00Z"),
  });
  assert.deepEqual(status, { [winR.id]: "champion", [champR.id]: "challenger" });
  assert.ok(onProbation(ledger).has(winR.id), "not a School graduate, still on probation");
  assert.equal(probations(ledger)[winR.id]?.startCount, 24);
  const promoted = changes.find((c) => c.action === "promoted");
  assert.match(promoted?.reason ?? "", new RegExp(`half size for its next ${PROBATION.ideas} graded ideas`));
  assert.match(promoted?.reason ?? "", /over 24 forward ideas/);
});

test("no message promises a council promotion, and the self-review never asks you to edit a recipe", () => {
  const cli = readFileSync(new URL("../src/cli.ts", import.meta.url), "utf8");
  assert.doesNotMatch(cli, /council promotes/);
  const review = readFileSync(new URL("../src/flow/selfReview.ts", import.meta.url), "utf8");
  assert.doesNotMatch(review, /in desk\/recipes/);
});
