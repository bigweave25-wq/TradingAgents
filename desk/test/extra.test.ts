import assert from "node:assert/strict";
import { test } from "node:test";
import type Anthropic from "@anthropic-ai/sdk";
import { Ledger } from "../src/core/db.ts";
import type { DeskConfig, Proposal } from "../src/core/types.ts";
import { PaperAdapter } from "../src/exec/paper.ts";
import { type AlertContext, budgetOnly, highConvictionExtra, issueAlert } from "../src/flow/morning.ts";
import { deskState } from "../src/flow/state.ts";
import { rule } from "../src/risk/riskDesk.ts";
import { CONFIG, recipe } from "./helpers.ts";

const CHAMP = recipe("champ");
const NOW = new Date("2026-12-15T14:00:00Z");
const CONF: DeskConfig = { ...CONFIG, caseAgainst: { model: "claude-opus-5-5" } };

const reply = (text: string) => async (): Promise<Anthropic.Message> =>
  ({
    id: "msg",
    type: "message",
    role: "assistant",
    model: "claude-opus-5-5",
    stop_reason: "end_turn",
    content: [{ type: "text", text, citations: null }],
  }) as unknown as Anthropic.Message;
const OK = reply('{"verdict":"ok","case":"Nothing stands out."}');

function idea(symbol: string, basedOn: string, target1: number): Proposal {
  return {
    id: `${basedOn}:${symbol}:${CHAMP.id}`,
    runId: "run",
    recipeId: CHAMP.id,
    agent: "rico",
    symbol,
    side: "long",
    basedOn,
    entryLow: 100,
    entryHigh: 100.5,
    stop: 99,
    target1,
    target2: target1 + 2,
    atr: 2,
    lastClose: 100,
    avgVolume: 5e6,
    score: 1,
    why: "test",
  };
}

/** `n` graded alerts for the champion, each worth `r` (worst case). */
function record(ledger: Ledger, n: number, r: number, tag = "H"): void {
  for (let i = 0; i < n; i++) {
    const p = idea(`${tag}${i}`, `2026-11-${String(1 + (i % 28)).padStart(2, "0")}`, 104);
    ledger.addProposal(p, 10, "alerted");
    ledger.addAlert({
      id: `alert:${p.id}`,
      proposalId: p.id,
      shares: 10,
      riskDollars: 15,
      outBy: "13:45",
      text: "t",
      createdAt: "2026-11-01T12:00:00Z",
    });
    ledger.saveOutcome({
      proposalId: p.id,
      order: "worst",
      tradeDate: p.basedOn,
      status: "close",
      fill: 100,
      exit: 100,
      r,
      pnl: 0,
    });
  }
}

function ctx(ledger: Ledger, ai = true): AlertContext {
  const state = { ...deskState(ledger, CONF, "2026-12-14", NOW), alertsToday: CONF.risk.maxAlertsPerDay };
  return {
    ledger,
    config: CONF,
    adapter: undefined as never,
    now: NOW,
    state,
    regime: null,
    result: { alerts: [], tickets: [], cases: [] },
    ...(ai ? { ai: { apiKey: undefined, create: OK as never } } : {}),
  };
}

test("only a spent daily budget, and nothing else, opens the door to the extra", () => {
  const ledger = new Ledger(":memory:");
  const c = ctx(ledger);
  assert.ok(budgetOnly(rule(idea("AAA", "2026-12-14", 105), c.state, CONF)));
  const cheap = { ...idea("AAA", "2026-12-14", 105), lastClose: 1 };
  assert.ok(!budgetOnly(rule(cheap, c.state, CONF)), "a second reason keeps it shut");
  assert.ok(!budgetOnly(rule(idea("AAA", "2026-12-14", 105), { ...c.state, alertsToday: 0 }, CONF)));
  ledger.close();
});

test("the extra needs a proven grade-A champion, 3x reward, and Ivan's ok", async () => {
  const ledger = new Ledger(":memory:");
  try {
    const p = idea("ZZZ", "2026-12-14", 105); // reward 4.5 against risk 1.5: 3x
    assert.equal(await highConvictionExtra(ctx(ledger), p, []), null, "unproven: no extra");
    record(ledger, 20, 0.2);
    assert.equal(await highConvictionExtra(ctx(ledger), p, []), null, "grade B: no extra");
    record(ledger, 20, 0.6, "K"); // 40 graded, average +0.4R: grade A
    assert.equal(
      await highConvictionExtra(ctx(ledger), idea("ZZZ", "2026-12-14", 103), []),
      null,
      "under 3x",
    );
    assert.equal(await highConvictionExtra(ctx(ledger, false), p, []), null, "Ivan off: no extra");
    const caution = {
      ...ctx(ledger),
      ai: { apiKey: undefined, create: reply('{"verdict":"caution","case":"x"}') as never },
    };
    assert.equal(await highConvictionExtra(caution, p, []), null, "Ivan not ok: no extra");
    const yes = await highConvictionExtra(ctx(ledger), p, []);
    assert.ok(yes?.ruling.approved);
    assert.equal(yes?.against.verdict, "ok");
  } finally {
    ledger.close();
  }
});

test("the extra is labeled on the alert and used once a day", async () => {
  const ledger = new Ledger(":memory:");
  try {
    record(ledger, 40, 0.5);
    const c = { ...ctx(ledger), adapter: PaperAdapter.fromConfig(CONF) };
    const p = idea("ZZZ", "2026-12-14", 105);
    const yes = await highConvictionExtra(c, p, []);
    assert.ok(yes);
    const alert = await issueAlert(c, p, yes.ruling, [], {
      recipeName: "champ",
      agents: "Rico",
      against: yes.against,
      extra: true,
    });
    assert.match(alert.text, /^HIGH-CONVICTION EXTRA \(over the daily budget of 3\)/);
    // Keyed by session, so the morning and intraday scans share it, even on a late hand-run scan.
    assert.equal(ledger.getState("extra:2026-12-14"), p.id);
    assert.equal(await highConvictionExtra(c, idea("YYY", "2026-12-14", 105), []), null, "one a day");
  } finally {
    ledger.close();
  }
});
