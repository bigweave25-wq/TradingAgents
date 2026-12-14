import assert from "node:assert/strict";
import { test } from "node:test";
import type Anthropic from "@anthropic-ai/sdk";
import { type Health, newWarnings, runHealth } from "../src/agents/chief.ts";
import { AI_DEFAULTS, AiDesk, estimateMonthly, monthSpend, SEAT_NAMES } from "../src/agents/seats.ts";
import { hankNote } from "../src/agents/team.ts";
import { Ledger } from "../src/core/db.ts";
import { checkSecRequest } from "../src/core/guard.ts";
import type { Recipe } from "../src/core/types.ts";
import { filingsLine, secGetter } from "../src/data/sec.ts";
import { onProbation, startProbation } from "../src/flow/probation.ts";
import { selfReview } from "../src/flow/selfReview.ts";
import { shiftDays } from "../src/lab/backtest.ts";
import { ONE_CHANGES } from "../src/lab/doctor.ts";
import { GENES, recipe, series } from "./helpers.ts";

function fakeCreate(text: string, calls: { n: number }) {
  return async (_p: Anthropic.MessageCreateParamsNonStreaming) => {
    calls.n++;
    return {
      stop_reason: "end_turn",
      content: [{ type: "text", text }],
      usage: { input_tokens: 2_000, output_tokens: 1_000 },
    } as unknown as Anthropic.Message;
  };
}

test("without a key every seat is off and the desk carries on", async () => {
  const ledger = new Ledger(":memory:");
  const ai = new AiDesk({ ledger, settings: AI_DEFAULTS, apiKey: undefined });
  assert.equal(ai.hasKey, false);
  for (const s of SEAT_NAMES) assert.equal(ai.seatOn(s), false);
  assert.equal(await ai.write("chief", "s", "p"), null);
  assert.equal(
    await hankNote(
      ai,
      series(250, (i) => 100 + i),
      200,
    ),
    null,
  );
  assert.equal(monthSpend(ledger).calls, 0);
});

test("a seat's call is labeled and its cost counted against the month's budget", async () => {
  const ledger = new Ledger(":memory:");
  const calls = { n: 0 };
  const now = () => new Date("2026-12-14T15:00:00Z");
  const ai = new AiDesk({
    ledger,
    settings: { ...AI_DEFAULTS, monthlyBudgetUsd: 0.03 },
    apiKey: undefined,
    create: fakeCreate("Calm, above its long average.", calls),
    now,
  });
  const note = await hankNote(
    ai,
    series(250, (i) => 100 + i),
    200,
  );
  assert.match(note ?? "", /^Hank.*\(AI draft\): Calm/);
  // 2,000 in at $4 and 1,000 out at $20 a million: $0.028.
  const spend = monthSpend(ledger, now());
  assert.equal(spend.calls, 1);
  assert.ok(Math.abs(spend.total - 0.028) < 1e-9);
  await ai.write("recap", "s", "p");
  assert.ok(ai.overBudget(), "over the $0.03 cap after the second call");
  assert.equal(await ai.write("recap", "s", "p"), null, "quiet once over budget");
  assert.equal(calls.n, 2);
});

test("a seat switched off in config stays quiet with a key", async () => {
  const ledger = new Ledger(":memory:");
  const calls = { n: 0 };
  const ai = new AiDesk({
    ledger,
    settings: { ...AI_DEFAULTS, seats: { coach: false } },
    apiKey: undefined,
    create: fakeCreate("x", calls),
  });
  assert.equal(ai.seatOn("coach"), false);
  assert.equal(ai.seatOn("chief"), true);
  assert.equal(await ai.write("coach", "s", "p"), null);
  assert.equal(calls.n, 0);
});

test("the monthly estimate covers all eight seats and stays modest", () => {
  const e = estimateMonthly(AI_DEFAULTS);
  assert.deepEqual(Object.keys(e.bySeat).sort(), [...SEAT_NAMES].sort());
  assert.ok(e.total > 5 && e.total < AI_DEFAULTS.monthlyBudgetUsd, `estimate ${e.total}`);
});

test("the Chief counts a skipped scan and review, but nothing due before the desk's first run", () => {
  const ledger = new Ledger(":memory:");
  assert.ok(
    runHealth(ledger).every((r) => r.missed === null),
    "no runs at all: nothing missed",
  );
  ledger.finishRun(ledger.startRun("scan"), "ran");
  ledger.finishRun(ledger.startRun("review"), "ran");
  assert.ok(
    runHealth(ledger).every((r) => r.missed === null),
    "right after the first run",
  );
  const later = new Date(Date.now() + 7 * 86_400_000);
  const missed = runHealth(ledger, later).flatMap((r) => (r.missed ? [r.kind] : []));
  assert.ok(missed.includes("scan") && missed.includes("review"), `missed: ${missed}`);
});

test("each Chief warning is sent once while it lasts, and again if it comes back", () => {
  const ledger = new Ledger(":memory:");
  const h = (problems: string[]) => ({ problems }) as unknown as Health;
  assert.deepEqual(newWarnings(ledger, h(["the morning scan for Mon, Dec 14 didn't run"])), [
    "CHIEF: the morning scan for Mon, Dec 14 didn't run.",
  ]);
  assert.deepEqual(newWarnings(ledger, h(["the morning scan for Mon, Dec 14 didn't run"])), []);
  assert.deepEqual(newWarnings(ledger, h([])), []);
  assert.equal(newWarnings(ledger, h(["the morning scan for Mon, Dec 14 didn't run"])).length, 1);
});

let n = 0;
function graded(ledger: Ledger, r: Recipe, rs: number[]) {
  for (const value of rs) {
    const day = shiftDays("2024-01-01", n++);
    const id = `${day}:ABC:${r.id}`;
    ledger.addProposal(
      {
        id,
        runId: "r",
        recipeId: r.id,
        agent: "rico",
        symbol: "ABC",
        side: r.genes.side,
        basedOn: day,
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
      },
      10,
      "alerted",
    );
    ledger.saveOutcome({
      proposalId: id,
      order: "worst",
      tradeDate: day,
      status: "close",
      fill: 10,
      exit: 10,
      r: value,
      pnl: 0,
    });
  }
}

test("probation: half size until ten more graded ideas, then passed or benched again", () => {
  const ledger = new Ledger(":memory:");
  const a = recipe("proba");
  graded(ledger, a, Array(5).fill(0.2));
  startProbation(ledger, a.id, 5, "test");
  assert.ok(onProbation(ledger).has(a.id));
  graded(ledger, a, Array(9).fill(0.3));
  assert.deepEqual(selfReview(ledger, [a]), [], "nine of ten: no verdict yet");
  graded(ledger, a, [0.3]);
  assert.equal(selfReview(ledger, [a])[0]?.action, "passed probation");
  assert.equal(onProbation(ledger).has(a.id), false);

  const b = recipe("probb");
  graded(ledger, b, Array(5).fill(0.2));
  startProbation(ledger, b.id, 5, "test");
  graded(ledger, b, Array(10).fill(-0.3));
  const [note] = selfReview(ledger, [b]);
  assert.equal(note?.action, "failed probation");
  assert.match(note?.reason ?? "", /benched again/, "the only champion on its side is benched, not retired");
});

test("the Doctor's one-step changes each move one setting and keep the genes valid", () => {
  for (const c of ONE_CHANGES) {
    const g = c.apply(GENES);
    if (!g) continue;
    const moved = Object.keys(GENES).filter(
      (k) => JSON.stringify(g[k as keyof typeof g]) !== JSON.stringify(GENES[k as keyof typeof GENES]),
    );
    assert.equal(moved.length, 1, `${c.label} moved ${moved}`);
    assert.ok(g.stopAtr > 0 && g.target1R > 0 && g.target2R >= g.target1R, c.label);
  }
});

test("the SEC guard allows only the free filing reads", () => {
  for (const ok of [
    "https://www.sec.gov/files/company_tickers.json",
    "https://data.sec.gov/submissions/CIK0000320193.json",
    "https://www.sec.gov/Archives/edgar/data/320193/000032019326000001/aapl-8k.htm",
  ])
    assert.doesNotThrow(() => checkSecRequest(ok));
  for (const bad of [
    "https://www.sec.gov/cgi-bin/browse-edgar?action=getcompany",
    "https://data.sec.gov/api/xbrl/frames/x.json",
    "http://data.sec.gov/submissions/CIK0000320193.json",
    "https://evil.example/submissions/CIK0000320193.json",
  ])
    assert.throws(() => checkSecRequest(bad), /paper-only guard/);
  assert.throws(() => checkSecRequest("https://www.sec.gov/files/company_tickers.json", "POST"));
});

test("filings read in plain words, and stay off without a contact email", () => {
  assert.equal(filingsLine([], 0), null);
  const line = filingsLine([{ form: "8-K", date: "2026-12-11", items: ["2.02", "9.01"], url: "u" }], 2);
  assert.match(
    line ?? "",
    /^FILINGS \(SEC, last few days\): 8-K on 2026-12-11: results \(earnings\); 2 insider Form 4s\.$/,
  );
  assert.equal(secGetter({}), null);
  assert.equal(secGetter({ SEC_CONTACT_EMAIL: "not an email" }), null);
  assert.ok(secGetter({ SEC_CONTACT_EMAIL: "desk@example.com" }));
});
