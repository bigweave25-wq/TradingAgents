import assert from "node:assert/strict";
import { test } from "node:test";
import type { Outcome, OutcomeStatus } from "../src/core/types.ts";
import { appUrl, cardLink, followUp, plainAlert, plainLine, scoreRank } from "../src/notify/plain.ts";

const P = {
  symbol: "AAPL",
  side: "long" as const,
  entryLow: 189.5,
  entryHigh: 190,
  target1: 196,
  stop: 187,
  why: "Closed at a 20-day high\non heavy volume",
};

test("the plain line reads as one sentence a beginner can act on", () => {
  assert.equal(
    plainLine(P, 8),
    "AAPL Buy 8/10: buy $190.00, sell $196.00, out at $187.00. Why: Closed at a 20-day high on heavy volume",
  );
  assert.equal(
    plainLine({ ...P, side: "short", target1: 180, stop: 193 }, 6),
    "AAPL Short 6/10: sell $189.50, buy back $180.00, out at $193.00. Why: Closed at a 20-day high on heavy volume",
  );
});

test("scores rank 1 to 10 among every idea", () => {
  assert.equal(scoreRank([], 3), 5);
  assert.equal(scoreRank([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 10), 10);
  assert.equal(scoreRank([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 1), 1);
});

test("the card link points at the Pages app, or nowhere without a site", () => {
  assert.equal(appUrl({ GITHUB_REPOSITORY: "Owner/Repo" }), "https://owner.github.io/Repo/app");
  assert.equal(
    appUrl({ DESK_APP_URL: "https://x.example/app/", GITHUB_REPOSITORY: "a/b" }),
    "https://x.example/app",
  );
  assert.equal(appUrl({}), null);
  assert.equal(
    cardLink("https://o.github.io/R/app", "2024-07-01:AAPL:r@x"),
    "https://o.github.io/R/app/#idea/2024-07-01%3AAAPL%3Ar%40x",
  );
  const text = plainAlert("line", "https://l", "detail");
  assert.ok(text.startsWith("line\nOpen the card: https://l\n\nDetails:\ndetail"));
  assert.ok(!plainAlert("line", null, "detail").includes("Open the card"));
});

test("follow-ups go out for a target or a stop only", () => {
  const o = (status: OutcomeStatus, r: number): Outcome => ({
    proposalId: "x",
    order: "worst",
    tradeDate: "",
    status,
    fill: 1,
    exit: 1,
    r,
    pnl: 0,
  });
  assert.equal(followUp(P, o("target1", 2), null), "AAPL hit its target (Buy): +2.00R on paper.");
  assert.match(
    followUp(P, o("stop", -1), "https://l") ?? "",
    /stopped out \(Buy\): -1.00R on paper.*\nCard: https:\/\/l$/s,
  );
  assert.equal(followUp(P, o("close", 0.2), null), null);
  assert.equal(followUp(P, o("no_fill", 0), null), null);
});
