import assert from "node:assert/strict";
import { test } from "node:test";
import type { ScoreboardSummary, StrategyState } from "../src/lab/scoreboardRound.ts";
import {
  appScoreboard,
  BOARD_LINES_MAX,
  scoreboardFailedLines,
  scoreboardLines,
} from "../src/report/scoreboard.ts";

function state(name: string, patch: Partial<StrategyState> = {}): StrategyState {
  return {
    strategy: `${name}@1`,
    name,
    classes: ["stocks"],
    tooFew: false,
    tier: "unproven",
    tierInForce: "unproven",
    tierSince: "2027-01-02",
    pending: null,
    score: 30,
    scoreRaw: 30,
    confidence: "Low",
    capReason: "fails the recent-half check (needs a positive average over 30+ trades in the newer half)",
    n: 30,
    avgR: 0.1,
    floor: -0.05,
    cumR: 3,
    replay: null,
    size: { multiplier: 1, trimmed: false, reason: "base" },
    ...patch,
  };
}

const summary = (states: StrategyState[], patch: Partial<ScoreboardSummary> = {}): ScoreboardSummary => ({
  asOf: "2027-02-06",
  mode: "shadow",
  states,
  changes: [],
  cells: { scored: states.length, tooFew: 3 },
  nextStepDate: "2027-02-27",
  ...patch,
});

/** The words that would claim a proven edge, with the honest negations taken out. */
const claims = (text: string) =>
  text.replace(/No strategy has (a )?proven (an )?edge( yet)?/gi, "").match(/\bproven\b|edge proven/i);

test("with nothing scored the block says so and says sizes stay at base", () => {
  const lines = scoreboardLines(summary([]));
  assert.match(lines[0] as string, /^SCOREBOARD \(shadow/);
  assert.match(lines.join("\n"), /Every size stays at base/);
  assert.equal(claims(lines.join("\n")), null);
});

test("one unproven strategy: tier counts, the ranking, no tier change, no edge claim, shadow wording", () => {
  const lines = scoreboardLines(summary([state("rico-breakout-long")]));
  const text = lines.join("\n");
  assert.match(text, /1 strategies scored, 0 with under 15/);
  assert.match(text, /Tiers in force: champion-candidate 0, promising 0, unproven 1, reject 0/);
  assert.match(text, /No strategy has a proven edge/);
  assert.match(text, /1\. rico-breakout-long \(stocks\): unproven, evidence 30 of 100/);
  assert.match(text, /No tier changed this week/);
  assert.match(text, /every strategy 1\.0, base size/);
  assert.match(text, /Next day a tier may move up: 2027-02-27/);
  assert.match(text, /no size, alert, veto or ticket is changed/);
  assert.equal(claims(text), null, text);
  assert.ok(lines.length <= BOARD_LINES_MAX);
});

test("top 5 and bottom 5 by evidence, however many strategies, within 25 lines", () => {
  const many = Array.from({ length: 14 }, (_, i) =>
    state(`s${i}`, { scoreRaw: 10 + i * 4, score: 10 + i * 4 }),
  );
  const lines = scoreboardLines(summary(many));
  const text = lines.join("\n");
  assert.ok(lines.length <= BOARD_LINES_MAX);
  const ranks = lines.filter((l) => /^ {2}\d+\. /.test(l));
  assert.equal(ranks.length, 10);
  assert.match(ranks[0] as string, /^ {2}1\. s13 /);
  assert.match(ranks[4] as string, /^ {2}5\. s9 /);
  assert.match(ranks[5] as string, /^ {2}10\. s4 /);
  assert.match(ranks[9] as string, /^ {2}14\. s0 /);
  assert.match(text, /Top by evidence/);
  assert.match(text, /Bottom by evidence/);
});

test("too-few strategies are counted and not ranked", () => {
  const lines = scoreboardLines(
    summary([
      state("a"),
      state("b", { tooFew: true, scoreRaw: null, score: null, tierInForce: null, tier: null, n: 4 }),
    ]),
  );
  const text = lines.join("\n");
  assert.match(text, /1 strategies scored, 1 with under 15/);
  assert.doesNotMatch(text, /\d+\. b /);
});

test("changes, waiting tier moves with their dates, and would-size trims are listed", () => {
  const lines = scoreboardLines(
    summary(
      [
        state("loser", {
          tierInForce: "reject",
          tier: "reject",
          scoreRaw: 5,
          score: 5,
          avgR: -0.4,
          size: { multiplier: 0.5, trimmed: true, reason: "clear loser" },
        }),
        state("riser", { tier: "promising", pending: { tier: "promising", on: "2027-02-27" } }),
      ],
      {
        changes: [
          {
            at: "x",
            strategy: "loser@1",
            name: "loser",
            from: "unproven",
            to: "reject",
            reason: "40 graded trades",
          },
        ],
      },
    ),
  );
  const text = lines.join("\n");
  assert.match(text, /Changed: loser unproven to reject/);
  assert.match(text, /Would move riser from unproven to promising on 2027-02-27/);
  assert.match(text, /Would size \(shadow, nothing is applied\): loser 0\.5; every other strategy 1\.0/);
});

test("a champion-candidate is called a candidate, never a result", () => {
  const champ = state("star", {
    tier: "champion-candidate",
    tierInForce: "champion-candidate",
    scoreRaw: 70,
    score: 70,
  });
  const text = scoreboardLines(summary([champ])).join("\n");
  assert.match(text, /Champion-candidate: star\. That is a candidate, not a result/);
  assert.doesNotMatch(text, /No strategy has a proven edge/);
  assert.equal(appScoreboard(summary([champ])).barMet, true);
  assert.equal(appScoreboard(summary([state("a")])).barMet, false);
});

test("a failed run says it is neutral", () => {
  assert.match(
    scoreboardFailedLines("boom").join(" "),
    /could not run this week \(boom\).*every size stays at base/,
  );
});

test("the app card holds aggregates only: no ticker, no fill, no chat id, no live level", () => {
  const states = [
    state("rico-breakout-long", { scoreRaw: 48, score: 40 }),
    state("quant@v1", { scoreRaw: 20, score: 20 }),
    ...["l1", "l2", "l3", "l4"].map((n) =>
      state(n, { tierInForce: "reject", tier: "reject", scoreRaw: 5, score: 5 }),
    ),
  ];
  const card = appScoreboard(summary(states));
  assert.equal(card.mode, "shadow");
  assert.equal(card.barMet, false);
  assert.equal(card.headline, "No strategy has proven an edge yet.");
  assert.deepEqual(card.tiers, { championCandidate: 0, promising: 0, unproven: 2, reject: 4 });
  assert.equal(card.top.length, 5);
  assert.equal(card.top[0]?.name, "rico-breakout-long");
  assert.equal(card.losers.length, 3);
  assert.equal(card.nextStepDate, "2027-02-27");
  const json = JSON.stringify(card);
  for (const key of ["symbol", "ticker", "fill", "chat", "entry", "stop", "target", "token"])
    assert.doesNotMatch(json, new RegExp(`"[^"]*${key}[^"]*":`, "i"), key);
  for (const ticker of ["AAPL", "MSFT", "NVDA", "AMD", "TSLA", "AMZN", "META", "GOOGL", "SPY", "QQQ"])
    assert.ok(!json.includes(`"${ticker}"`), ticker);
  assert.equal(claims(card.headline), null);
});

test("strategies are ranked and headlined by the capped score; the raw points are only shown beside it", () => {
  const lines = scoreboardLines(
    summary([
      state("lucky", { scoreRaw: 76, score: 40, tierInForce: "unproven" }),
      state("steady", { scoreRaw: 45, score: 45 }),
      state("meh", { scoreRaw: 30, score: 30 }),
    ]),
  );
  const ranks = lines.filter((l) => /^ {2}\d+\. /.test(l));
  assert.match(ranks[0] as string, /^ {2}1\. steady /, "45 after no cap beats 76 raw capped to 40");
  assert.match(ranks[1] as string, /^ {2}2\. lucky .*evidence 40 of 100 \(76 raw, before the cap\)/);
  assert.doesNotMatch(ranks[0] as string, /raw/);
  assert.match(ranks[2] as string, /^ {2}3\. meh /);
  const card = appScoreboard(
    summary([state("lucky", { scoreRaw: 76, score: 40 }), state("steady", { scoreRaw: 45, score: 45 })]),
  );
  assert.deepEqual(
    card.top.map((t) => [t.name, t.score]),
    [
      ["steady", 45],
      ["lucky", 40],
    ],
  );
});

test("the 25-line cap never drops the would-size, next-date and capped-why lines", () => {
  const many = Array.from({ length: 30 }, (_, i) =>
    state(`s${i}`, {
      scoreRaw: 10 + i,
      score: 10 + i,
      pending: { tier: "promising", on: "2027-03-06" },
      size:
        i === 3
          ? { multiplier: 0.5, trimmed: true, reason: "clear loser" }
          : { multiplier: 1, trimmed: false, reason: "base" },
    }),
  );
  const changes = Array.from({ length: 9 }, (_, i) => ({
    at: "x",
    strategy: `c${i}@1`,
    name: `c${i}`,
    from: "unproven" as const,
    to: "reject" as const,
    reason: "40 graded trades",
  }));
  const lines = scoreboardLines(
    summary(many, { changes: [...changes, ...changes.map((c) => ({ ...c, from: null }))] }),
  );
  assert.ok(lines.length <= BOARD_LINES_MAX, `${lines.length} lines`);
  const text = lines.join("\n");
  assert.match(text, /Would size \(shadow, nothing is applied\): s3 0\.5/);
  assert.match(text, /Next day a tier may move up: 2027-02-27/);
  assert.match(text, /Why the best is capped: s29 fails the recent-half check/);
  assert.match(lines.at(-1) as string, /Why the best is capped/, "the safety lines are the last ones");
  assert.match(text, /Top by evidence/);
  // Worst case for the old truncation: every optional block full at once.
  for (const k of [0, 1, 5, 14, 30]) {
    const some = scoreboardLines(summary(many.slice(0, Math.max(1, k)), { changes }));
    assert.ok(some.length <= BOARD_LINES_MAX);
    assert.match(some.join("\n"), /Would size \(shadow/);
    assert.match(some.join("\n"), /Next day a tier may move up/);
  }
});
