import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ConfigError, loadConfig } from "../src/core/config.ts";
import { Ledger, type TicketRow } from "../src/core/db.ts";
import type { Bar, DeskConfig, ExecutionSettings, Proposal } from "../src/core/types.ts";
import { gradeDay } from "../src/engine/grade.ts";
import {
  type ExecutionAdapter,
  NotPaperError,
  requirePaper,
  type TicketResult,
} from "../src/exec/adapter.ts";
import {
  fileTicket,
  gateKey,
  gateScore,
  readGateVerdict,
  saveGateVerdicts,
  settleTickets,
} from "../src/exec/engine.ts";
import { PaperAdapter } from "../src/exec/paper.ts";
import { harshPaperAdapter } from "../src/exec/paperCosts.ts";
import { buildTicket, copyTicket, type OrderTicket, ticketLine } from "../src/exec/ticket.ts";
import { morningScan } from "../src/flow/morning.ts";
import { shiftDays } from "../src/lab/backtest.ts";
import { equityCurve } from "../src/report/app.ts";
import { dashboardHtml } from "../src/report/dashboard.ts";
import { bar, CONFIG, fakeProvider, recipe, series } from "./helpers.ts";

const IDEA: Proposal = {
  id: "2024-07-01:ABC:long@x",
  runId: "run",
  recipeId: "long@x",
  agent: "rico",
  symbol: "ABC",
  side: "long",
  basedOn: "2024-07-01",
  entryLow: 100,
  entryHigh: 101,
  stop: 99,
  target1: 105,
  target2: 107,
  atr: 2,
  lastClose: 99.5,
  avgVolume: 2e6,
  score: 1,
  why: "test",
};

const withConfig = (execution: ExecutionSettings): DeskConfig => ({ ...CONFIG, execution });
const T0 = "2024-07-01T13:00:00.000Z";

test("a ticket carries symbol, side, quantity, entry at open, stop, targets and time limit", () => {
  const t = buildTicket(IDEA, 25, CONFIG, T0);
  assert.equal(t.id, "ticket:2024-07-01:ABC:long@x");
  assert.equal(t.alertId, "alert:2024-07-01:ABC:long@x");
  assert.equal(t.action, "buy");
  assert.equal(t.quantity, 25, "default sizing takes the Risk Desk's size");
  assert.deepEqual(t.entry, { at: "open", low: 100, high: 101 });
  assert.equal(t.stop, 99);
  assert.deepEqual(t.targets, [
    { price: 105, quantity: 12 },
    { price: 107, quantity: 13 },
  ]);
  assert.deepEqual(t.timeLimit, {
    after: "2024-07-01",
    session: "2024-07-02",
    outBy: "13:45",
    timezone: "MT",
  });
  assert.equal(t.riskDollars, 50, "25 shares x $2 from the far end to the stop");
  assert.match(
    ticketLine(t),
    /^PAPER TICKET: BUY 25 ABC at the open inside \$100\.00-\$101\.00, stop \$99\.00/,
  );
  assert.match(ticketLine(t), /flat by 1:45 PM MT .* no broker gets it\.$/);
  const short = buildTicket({ ...IDEA, side: "short" }, 10, CONFIG, T0);
  assert.equal(short.action, "sell_short");
  assert.match(ticketLine(short), /SELL SHORT 10 ABC .* cover 5 at/);
});

test("the copy-ready ticket lists symbol, side, size, stop-limit entry, stop and targets", () => {
  const t = buildTicket(IDEA, 25, CONFIG, T0);
  assert.equal(
    copyTicket(t),
    [
      "ORDER TICKET (copy it into your app yourself; the desk places nothing)",
      "Symbol: ABC",
      "Side: Buy",
      "Quantity: 25",
      "Order type: Stop limit, Day. Stop $100.00, limit $101.00",
      "Cancel it if it opens above $101.00: the paper record counts that day as expired.",
      "Stop loss: Sell 25 at $99.00 (stop, Day)",
      "Target: Sell 12 at $105.00 and 13 at $107.00 (limit, Day)",
      "Out by: 1:45 PM MT. Cancel whatever is left and close the position.",
    ].join("\n"),
  );
  const short = copyTicket(buildTicket({ ...IDEA, side: "short" }, 10, CONFIG, T0));
  assert.match(short, /Side: Sell short\n.*\nOrder type: Stop limit, Day\. Stop \$101\.00, limit \$100\.00/);
  assert.match(short, /Buy to cover 5 at/);
  assert.match(short, /Cancel it if it opens below \$100\.00/, "a short's gap is downward");
  assert.match(copyTicket(buildTicket(IDEA, 0, CONFIG, T0)), /size is 0 shares/);
  assert.equal(copyTicket(buildTicket(IDEA, 1, CONFIG, T0)).includes("Sell 1 at $107.00"), true);
});

test("the position-size setting sizes tickets, never above the Risk Desk", () => {
  assert.equal(
    buildTicket(IDEA, 25, withConfig({ sizing: "shares", shares: 10, gateTrades: 50 }), T0).quantity,
    10,
  );
  const capped = buildTicket(IDEA, 25, withConfig({ sizing: "shares", shares: 100, gateTrades: 50 }), T0);
  assert.equal(capped.quantity, 25);
  assert.match(capped.sizing, /cut to the Risk Desk's 25/);
  // $1,500 at the far end of the range ($101) buys 14 shares.
  assert.equal(
    buildTicket(IDEA, 25, withConfig({ sizing: "dollars", dollars: 1500, gateTrades: 50 }), T0).quantity,
    14,
  );
});

test("the config checks the execution settings", () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-config-"));
  try {
    const path = join(dir, "desk.json");
    const base = { ...CONFIG };
    writeFileSync(path, JSON.stringify({ ...base, execution: { sizing: "risk", gateTrades: 50 } }));
    assert.equal(loadConfig(path).execution?.gateTrades, 50);
    for (const execution of [
      { sizing: "margin", gateTrades: 50 },
      { sizing: "shares", gateTrades: 50 },
      { sizing: "risk", gateTrades: 0 },
    ]) {
      writeFileSync(path, JSON.stringify({ ...base, execution }));
      assert.throws(() => loadConfig(path), ConfigError, JSON.stringify(execution));
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the paper adapter fills at the open against the next session, like the grader", async () => {
  const paper = new PaperAdapter({ slippageBps: 5, commissionPerShare: 0 });
  const t = buildTicket(IDEA, 20, CONFIG, T0);
  assert.equal(await paper.settle(t, [bar("2024-07-01", 99, 100, 98, 99.5)]), null, "session not traded yet");

  const session = bar("2024-07-02", 100.5, 107.5, 100.2, 106);
  const result = await paper.settle(t, [bar("2024-07-01", 99, 100, 98, 99.5), session]);
  const graded = gradeDay(IDEA.id, { ...IDEA, shares: 20 }, session, paper.costs, "worst");
  assert.ok(result);
  assert.equal(result.status, "target2");
  assert.equal(result.fill, graded.fill, "filled at the open, inside the range, plus slippage");
  assert.equal(result.fill, 100.5502);
  assert.equal(result.pnl, graded.pnl);
  assert.equal(result.r, graded.r);

  const gappedPast = await paper.settle(t, [bar("2024-07-02", 102, 104, 101.5, 103)]);
  assert.equal(gappedPast?.status, "expired");
  assert.equal(gappedPast?.fill, null);
});

test("only a paper adapter is allowed", async () => {
  const real: ExecutionAdapter = {
    name: "some-broker",
    paper: false,
    accept: async () => {},
    settle: async () => null,
    cancel: async () => {},
  };
  assert.throws(() => requirePaper(real), NotPaperError);
  const ledger = new Ledger(":memory:");
  try {
    await assert.rejects(fileTicket(ledger, real, buildTicket(IDEA, 10, CONFIG, T0)), NotPaperError);
    assert.equal(ledger.tickets().length, 0, "nothing is saved for a refused adapter");
    await assert.rejects(settleTickets(ledger, real, fakeProvider(new Map())), NotPaperError);
  } finally {
    ledger.close();
  }
});

test("the engine settles working tickets into the ledger, and the kill switch cancels later ones", async () => {
  const ledger = new Ledger(":memory:");
  try {
    const paper = PaperAdapter.fromConfig(CONFIG);
    const day1 = buildTicket(IDEA, 20, CONFIG, T0);
    const day2 = buildTicket({ ...IDEA, id: "2024-07-02:ABC:long@x", basedOn: "2024-07-02" }, 20, CONFIG, T0);
    await fileTicket(ledger, paper, day1);
    await fileTicket(ledger, paper, day2);
    assert.equal(ledger.tickets("working").length, 2);

    const bars = new Map<string, Bar[]>([
      ["ABC", [bar("2024-07-01", 99, 100, 98, 99.5), bar("2024-07-02", 100.5, 102, 98.5, 99)]],
    ]);
    const now = new Date("2024-07-03T12:00:00Z");
    const first = await settleTickets(ledger, paper, fakeProvider(bars), now);
    assert.equal(first.settled.length, 1, "day 2's session hasn't traded yet");
    const settled = ledger.ticket(day1.id);
    assert.equal(settled?.state, "settled");
    assert.equal(settled?.result?.status, "stop");
    assert.equal(settled?.result?.pnl, -30, "filled at the open, $100.50, out at $99");
    assert.equal(ledger.ticket(day2.id)?.state, "working");

    ledger.setState("kill_switch", "on");
    const second = await settleTickets(ledger, paper, fakeProvider(bars), now);
    assert.deepEqual(second.cancelled, [day2.id]);
    assert.equal(ledger.ticket(day2.id)?.state, "cancelled");
    assert.equal(ledger.ticket(day2.id)?.note, "kill switch");
  } finally {
    ledger.close();
  }
});

function settledRow(i: number, r: number, pnl: number, fill: number | null = 100): TicketRow {
  const ticket: OrderTicket = buildTicket(
    { ...IDEA, id: `d${i}:ABC:x`, basedOn: shiftDays("2024-01-01", i) },
    10,
    CONFIG,
    T0,
  );
  return {
    ticket,
    adapter: "paper",
    state: "settled",
    note: null,
    result: {
      ticketId: ticket.id,
      tradeDate: ticket.timeLimit.after,
      status: fill === null ? "no_fill" : "close",
      fill,
      exit: fill,
      r,
      pnl,
      costs: { slippageBps: 5, commissionPerShare: 0 },
    },
  };
}

test("the money gate needs 50 filled paper trades, positive R, a small drawdown and to beat SPY", () => {
  const empty = gateScore([], CONFIG);
  assert.equal(empty.needed, 50);
  assert.equal(empty.passed, false);
  assert.deepEqual(empty.missing, [
    "50 more filled paper trades",
    "a positive average R after costs",
    "a return above SPY's (no SPY prices to compare yet)",
  ]);
  const flatSpy = series(120, () => 400);
  const risingSpy = series(120, (i) => 400 + i * 0.5);

  const rows = Array.from({ length: 50 }, (_, i) => settledRow(i + 1, i % 2 ? 0.5 : -0.2, i % 2 ? 25 : -10));
  rows.push(settledRow(60, 0, 0, null));
  const passed = gateScore(rows, CONFIG, flatSpy);
  assert.equal(passed.trades, 50);
  assert.equal(passed.unfilled, 1, "a ticket that never filled is not a trade");
  assert.ok(Math.abs((passed.avgR ?? 0) - 0.15) < 1e-9);
  assert.equal(passed.pnl, 375);
  assert.equal(passed.winRate, 0.5);
  assert.equal(passed.passed, true);
  assert.equal(passed.returnPct, 3.75);
  assert.equal(passed.spyReturnPct, 0);
  const beaten = gateScore(rows, CONFIG, risingSpy);
  assert.equal(beaten.passed, false, "3.75% is not enough while SPY rose more");
  assert.match(beaten.missing.join(), /a return above SPY's \d+\.\d\d% over the same days/);
  assert.ok(gateScore(rows, CONFIG).missing.some((m) => /no SPY prices/.test(m)));

  const short = gateScore(rows.slice(0, 30), CONFIG, flatSpy);
  assert.deepEqual(short.missing, ["20 more filled paper trades"]);
  const deep = gateScore([...rows, settledRow(99, -5, -900)], CONFIG, flatSpy);
  assert.ok(deep.missing.includes("drawdown under 8%"), JSON.stringify(deep));
  assert.equal(
    gateScore(rows, withConfig({ sizing: "risk", gateTrades: 100 })).missing[0],
    "50 more filled paper trades",
  );
});

test("the gate verdict is the full test, not the trade count, and is saved per bucket in the ledger", () => {
  const flatSpy = series(120, () => 400);
  // 50 filled trades, every one a small loser: enough trades, but no edge.
  const losers = Array.from({ length: 50 }, (_, i) => settledRow(i + 1, -0.1, -5));
  const intraday = Array.from({ length: 3 }, (_, i) => {
    const row = settledRow(200 + i, 0.4, 20);
    return { ...row, ticket: { ...row.ticket, proposalId: `${row.ticket.proposalId}~intraday` } };
  });
  const saved = new Map<string, string>();
  const ledger = {
    tickets: () => [...losers, ...intraday],
    setState: (k: string, v: string) => void saved.set(k, v),
    getState: (k: string) => saved.get(k) ?? null,
  };
  const verdicts = saveGateVerdicts(ledger, CONFIG, flatSpy, new Date("2024-07-02T20:00:00Z"));
  assert.equal(verdicts.core.trades, 50);
  assert.equal(verdicts.core.passed, false, "50 losing trades must not pass the gate");
  assert.ok(verdicts.core.avgR !== null && verdicts.core.avgR < 0);
  assert.equal(verdicts.intraday.trades, 3, "intraday keeps its own verdict");
  assert.equal(verdicts.intraday.passed, false);
  const core = readGateVerdict(ledger, "core");
  assert.deepEqual(
    { passed: core?.passed, trades: core?.trades, avgR: core?.avgR, date: core?.date },
    { passed: false, trades: 50, avgR: -0.1, date: "2024-07-02" },
  );
  assert.ok(saved.has(gateKey("moonshot")) && saved.has(gateKey("crypto")) && saved.has(gateKey("futures")));
  // The league's bigger caps follow the full verdict, never the trade count alone.
  const cli = readFileSync(new URL("../src/cli.ts", import.meta.url), "utf8");
  assert.doesNotMatch(cli, /gatePassed:\s*gate\.trades/);
  assert.match(cli, /gatePassed: gate\.core\.passed/);
});

test("every run settles paper tickets at the harsh costs, the morning scan's and intraday's too", async () => {
  const ledger = new Ledger(":memory:");
  ledger.addProposal(IDEA, 25, "alerted");
  const t = buildTicket(IDEA, 25, CONFIG, T0);
  const bars = [bar("2024-07-01", 100, 100, 100, 100), bar("2024-07-02", 100.5, 104, 100.2, 103)];
  const base = await PaperAdapter.fromConfig(CONFIG).settle(t, bars);
  const harsh = await harshPaperAdapter(CONFIG, ledger, null).settle(t, bars);
  assert.ok(base && harsh);
  assert.ok((harsh?.fill ?? 0) > (base?.fill ?? 0), "a worse fill than the base guess");
  assert.ok((harsh?.pnl ?? 0) < (base?.pnl ?? 0));
  // The ledger keeps what it was charged, for the money gate's doubled-cost test.
  ledger.addTicket(t, "paper");
  ledger.settleTicket(harsh);
  assert.deepEqual(ledger.ticket(t.id)?.result?.costs, harsh.costs);
  assert.ok((harsh.costs?.slippageBps ?? 0) >= 10);
  // The CLI builds every run's paper engine through the one harsh path, with the ledger.
  const cli = readFileSync(new URL("../src/cli.ts", import.meta.url), "utf8");
  assert.doesNotMatch(cli, /paperAdapter\(config\)/, "no paper engine at base costs");
  assert.doesNotMatch(cli, /PaperAdapter\.fromConfig/);
  assert.equal((cli.match(/ paperAdapter\(config, ledger\)/g) ?? []).length, 2, "scan and intraday");
  assert.equal((cli.match(/harshPaperAdapter\(config, ledger, minutes\)/g) ?? []).length, 1, "review");
});

test("each alert files a paper ticket, shown on the alert, and the next scan scores it", async () => {
  const ledger = new Ledger(":memory:");
  const dir = mkdtempSync(join(tmpdir(), "desk-"));
  try {
    const recipes = [recipe("long")];
    const data = new Map([["UP1", series(80, (i) => 50 + i * 0.5)]]);
    const config = { ...CONFIG, watchlist: ["UP1"] };
    const first = await morningScan({
      ledger,
      config,
      recipes,
      provider: fakeProvider(data),
      alertsDir: dir,
      now: new Date("2024-07-15T12:00:00Z"),
    });
    assert.equal(first.alerts.length, 1);
    assert.equal(first.tickets.length, 1);
    const [alert] = first.alerts;
    const [ticket] = first.tickets;
    assert.ok(alert && ticket);
    assert.equal(ticket.alertId, alert.id);
    assert.equal(alert.shares, ticket.quantity);
    assert.match(alert.text, /\nPAPER TICKET: BUY \d+ UP1 at the open/);
    assert.equal(ledger.ticket(ticket.id)?.state, "working");

    const last = data.get("UP1")?.at(-1);
    assert.ok(last);
    const next = new Date(`${last.date}T12:00:00Z`);
    next.setUTCDate(next.getUTCDate() + (next.getUTCDay() === 5 ? 3 : 1));
    const day = next.toISOString().slice(0, 10);
    data
      .get("UP1")
      ?.push(
        bar(
          day,
          ticket.entry.low + 0.01,
          (ticket.targets[1]?.price ?? 0) + 0.01,
          ticket.entry.low,
          ticket.entry.high,
        ),
      );
    const second = await morningScan({
      ledger,
      config,
      recipes,
      provider: fakeProvider(data),
      alertsDir: dir,
      now: new Date(`${day}T23:00:00Z`),
    });
    assert.equal(second.execution.settled.length, 1);
    assert.equal(ledger.ticket(ticket.id)?.result?.status, "target2");
    assert.equal(gateScore(ledger.tickets(), config).trades, 1);
  } finally {
    ledger.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the dashboard shows the money gate and every ticket, and nothing private", () => {
  const rows = [settledRow(1, 0.5, 25), { ...settledRow(2, 0, 0), state: "working" as const, result: null }];
  const html = dashboardHtml({
    ideas: [],
    graded: [],
    config: CONFIG,
    spy: null,
    generatedAt: new Date(T0),
    tickets: rows,
  });
  assert.match(html, /Paper tickets and the money gate/);
  assert.match(html, /<strong>1 of 50<\/strong> filled paper trades/);
  assert.match(html, /Still needs: 49 more filled paper trades/);
  assert.match(html, /Buy 10/);
  assert.match(html, /\+\$25\.00|\$25\.00/);
  assert.match(html, /Working/);
  assert.doesNotMatch(html, /chat|token/i);
});

test("the gate wants an edge that is not luck and survives doubled costs", () => {
  const flatSpy = series(120, () => 400);
  // Mostly small losses and two big wins: positive on average, but a resample easily drops the wins.
  const lucky = Array.from({ length: 50 }, (_, i) =>
    settledRow(i + 1, i < 2 ? 20 : -0.5, i < 2 ? 1000 : -10),
  );
  const g = gateScore(lucky, CONFIG, flatSpy);
  assert.ok((g.avgR ?? 0) > 0);
  assert.ok((g.avgRFloor ?? 1) <= 0);
  assert.ok(g.missing.some((m) => /cautious floor/.test(m)));
  // A thin edge: risk is $2 a share (101 to 99), costs on $100 at 5 bps a side are $0.10, so 0.05R.
  const thin = Array.from({ length: 50 }, (_, i) => settledRow(i + 1, 0.03, 30));
  const t = gateScore(thin, { ...CONFIG, costs: { slippageBps: 5, commissionPerShare: 0 } }, flatSpy);
  assert.ok(Math.abs((t.avgRDoubleCost ?? 0) - -0.02) < 1e-9);
  assert.ok(t.missing.includes("a positive average R even with costs doubled"));
  // What the ticket paid is charged again, whatever the base guess says: 15 bps a side is 0.15R here.
  const base = { ...CONFIG, costs: { slippageBps: 5, commissionPerShare: 0 } };
  const paid = (costs?: { slippageBps: number; commissionPerShare: number }) =>
    thin.map((row) => {
      const { costs: _, ...result } = row.result as TicketResult;
      return { ...row, result: costs ? { ...result, costs } : result };
    });
  const harsh = gateScore(paid({ slippageBps: 15, commissionPerShare: 0 }), base, flatSpy);
  assert.ok(Math.abs((harsh.avgRDoubleCost ?? 0) - -0.12) < 1e-9);
  // A ticket from before its costs were kept pays the least any paper trade pays, also 15 bps.
  assert.equal(gateScore(paid(), base, flatSpy).avgRDoubleCost, harsh.avgRDoubleCost);
});

test("the app's equity curve ends where the money gate's return against SPY does", () => {
  const risingSpy = series(120, (i) => 400 + i * 0.5);
  const rows = Array.from({ length: 6 }, (_, i) => settledRow(i + 1, i % 2 ? 0.5 : -0.2, i % 2 ? 25 : -10));
  rows.push(settledRow(9, 0, 0, null));
  const curve = equityCurve(rows, CONFIG, risingSpy);
  const gate = gateScore(rows, CONFIG, risingSpy);
  assert.equal(curve.length, 7, "one point per day a trade filled, plus the last settled day");
  assert.equal(curve.at(-1)?.[1], gate.returnPct);
  assert.equal(curve.at(-1)?.[2], gate.spyReturnPct);
  assert.deepEqual(equityCurve([], CONFIG, risingSpy), []);
});
