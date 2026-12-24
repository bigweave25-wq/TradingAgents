import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { zonedInstant } from "../src/core/calendar.ts";
import { Ledger } from "../src/core/db.ts";
import type { Alert, Bar, Proposal } from "../src/core/types.ts";
import { gradeMinutes } from "../src/engine/gradeMinutes.ts";
import { dayScorecard } from "../src/flow/dayScore.ts";
import { type Cue, cueText, dueCues, sendCues, type Taken, tradesOn } from "../src/flow/exitCues.ts";
import { openCheckText, openVerdict } from "../src/flow/openCheck.ts";
import { dropTightStops, openR, saveWait, waitLine, waitR, waitRecord } from "../src/flow/waitOpen.ts";
import {
  findGaps,
  GAP_GO,
  gapGoText,
  gradeGap,
  judgeGapGo,
  runGapGo,
  type VolMinute,
} from "../src/lab/gapGo.ts";
import { series } from "./helpers.ts";

const P: Proposal = {
  id: "p1",
  runId: "r",
  recipeId: "rec",
  agent: "rico",
  atr: 2,
  lastClose: 100,
  avgVolume: 1e7,
  why: "test",
  symbol: "ABC",
  side: "long",
  basedOn: "2027-01-11",
  entryLow: 99,
  entryHigh: 100,
  stop: 95,
  target1: 110,
  target2: 120,
  score: 1,
};

// --- 1. Exit cues ---

test("exit cues: half off at target 1, the plan's stop kept on the rest, as paper grading plays it", () => {
  const none = new Set<never>();
  const day = { nearOutBy: false, dayTrade: true };
  assert.deepEqual(dueCues({ p: P, last: 102, sent: none, ...day }), []);
  assert.deepEqual(dueCues({ p: P, last: 105, sent: none, ...day }), [], "+1R moves no stop on a day trade");
  assert.deepEqual(dueCues({ p: P, last: 110.5, sent: none, ...day }), ["target1"]);
  assert.match(
    cueText("target1", P, 110.5),
    /Keep the stop on the rest at \$95\.00, with target 2 at \$120\.00/,
  );
  const after = new Set(["target1"] as const);
  assert.deepEqual(dueCues({ p: P, last: 99.9, sent: after, ...day }), [], "below the entry, above the stop");
  assert.deepEqual(dueCues({ p: P, last: 95, sent: after, ...day }), ["stop"]);
  assert.match(cueText("stop", P, 94), /stop \$95\.00 was hit/);
  assert.deepEqual(dueCues({ p: P, last: 103, sent: none, ...day, nearOutBy: true }), ["outby"]);
  assert.deepEqual(
    dueCues({ p: P, last: 90, sent: new Set(["stop"]), ...day, nearOutBy: true }),
    [],
    "done after a stop",
  );
  const short = { ...P, side: "short" as const, entryLow: 99, stop: 104, target1: 90, target2: 85 };
  assert.deepEqual(dueCues({ p: short, last: 89, sent: none, ...day }), ["target1"]);
  assert.match(cueText("target1", short, 89), /Buy back half at \$90\.00/);
  const timed = { ...P, exit: "time" as const };
  assert.deepEqual(dueCues({ p: timed, last: 111, sent: none, ...day }), [], "a time exit has no targets");
});

test("a minute-graded day trade ends where the exit cues say it does", () => {
  // Up to target 1, back below the entry, then up again: paper keeps the second half to the close.
  const closes = [100, 111, 98, 104];
  const minutes = closes.map((c, i) => ({
    t: new Date(Date.parse("2027-01-12T15:00:00Z") + i * 60_000).toISOString(),
    open: closes[i - 1] ?? 99.5,
    high: Math.max(c, closes[i - 1] ?? 99.5),
    low: Math.min(c, closes[i - 1] ?? 99.5),
    close: c,
  }));
  const costs = { slippageBps: 0, commissionPerShare: 0 };
  const graded = gradeMinutes("p1", { ...P, shares: 10 }, minutes, new Date("2027-01-12T20:45:00Z"), costs);
  assert.equal(graded?.status, "target1");
  assert.equal(graded?.exit, (110 + 104) / 2);
  const sent = new Set<Cue>();
  const cues = closes.map((last) => {
    const due = dueCues({ p: P, last, sent, nearOutBy: false, dayTrade: true });
    for (const c of due) sent.add(c);
    return due;
  });
  assert.deepEqual(cues, [[], ["target1"], [], []], "no cue sends you out before paper gets out");
});

test("breakeven is only for a multi-day plan that has it, from the next session", async () => {
  const swing = { ...P, breakEvenR: 1 };
  const at = { sent: new Set<never>(), nearOutBy: false, dayTrade: false };
  assert.deepEqual(dueCues({ p: P, last: 105, ...at }), [], "no breakEvenR, no move");
  assert.deepEqual(dueCues({ p: swing, last: 105, ...at }), ["breakeven"]);
  assert.deepEqual(dueCues({ p: swing, last: 105, ...at, dayTrade: true }), []);
  const ledger = new Ledger(":memory:");
  const alert = {
    id: "a2",
    proposalId: "p1",
    shares: 10,
    riskDollars: 50,
    outBy: "",
    text: "",
    createdAt: "",
  };
  const taken: Taken[] = [{ alert, p: swing, dayTrade: false, outBy: null }];
  const sent: string[] = [];
  const run = (last: number, when: string) =>
    sendCues(ledger, taken, new Map([["ABC", last]]), async (t) => void sent.push(t), new Date(when));
  assert.equal(await run(105, "2027-01-12T16:00:00Z"), 1);
  assert.match(sent[0] ?? "", /from the next session, move your stop to breakeven, \$100\.00/);
  assert.equal(await run(99, "2027-01-12T18:00:00Z"), 0, "the same session still has the plan's stop");
  assert.equal(await run(99, "2027-01-13T16:00:00Z"), 1);
  assert.match(sent[1] ?? "", /back to breakeven\. Get out/);
  ledger.close();
});

test("the out-by cue follows the session a plan trades in, also one sent the evening before", () => {
  // Planned from Monday 2027-01-11's close: sent that evening or the next morning, it trades Tuesday.
  assert.equal(tradesOn({ basedOn: "2027-01-11" }, "2027-01-12"), true);
  assert.equal(tradesOn({ basedOn: "2027-01-11" }, "2027-01-11"), false);
  // Friday's plan trades Monday; and an intraday idea spotted Tuesday was planned from Monday's bar.
  assert.equal(tradesOn({ basedOn: "2027-01-08" }, "2027-01-11"), true);
  const cli = readFileSync(new URL("../src/cli.ts", import.meta.url), "utf8");
  assert.match(cli, /outBy: dayTrade && tradesOn\(p, ny\.date\) \? outByToday : null/);
  assert.doesNotMatch(cli, /newYorkNow\(new Date\(alert\.createdAt\)\)\.date === ny\.date/);
});

test("exit cues go once each and are remembered in the ledger", async () => {
  const ledger = new Ledger(":memory:");
  const alert: Alert = {
    id: "a1",
    proposalId: "p1",
    shares: 10,
    riskDollars: 50,
    outBy: "13:45",
    text: "",
    createdAt: "2027-01-12T13:00:00Z",
  };
  const taken: Taken[] = [{ alert, p: P, dayTrade: true, outBy: new Date("2027-01-12T20:45:00Z") }];
  const sent: string[] = [];
  const send = async (t: string) => {
    sent.push(t);
  };
  const at = new Date("2027-01-12T16:00:00Z");
  assert.equal(await sendCues(ledger, taken, new Map([["ABC", 105]]), send, at), 0);
  assert.equal(await sendCues(ledger, taken, new Map([["ABC", 111]]), send, at), 1);
  assert.equal(await sendCues(ledger, taken, new Map([["ABC", 112]]), send, at), 0);
  assert.match(sent[0] ?? "", /target 1 reached/);
  const late = new Date("2027-01-12T20:35:00Z");
  assert.equal(await sendCues(ledger, taken, new Map([["ABC", 108]]), send, late), 1);
  assert.match(sent[1] ?? "", /out-by time is close/);
  assert.equal(await sendCues(ledger, taken, new Map([["ABC", 90]]), send, late), 0, "nothing after out-by");
  ledger.close();
});

// --- 2. Gap-and-go lab test ---

/** 250 rising days, then a 5% gap up on the last day. */
function gapper(): Bar[] {
  const bars = series(250, (i) => 50 + i * 0.1, "2026-01-01");
  const last = bars.at(-1) as Bar;
  bars.push({ ...last, date: "2027-01-12", open: last.close * 1.05, close: last.close * 1.06 });
  return bars.map((b) => ({ ...b, volume: 2e6 }));
}

const minute = (hhmm: string, o: number, h: number, l: number, c: number, v: number): VolMinute => ({
  t: zonedInstant("2027-01-12", hhmm, "America/New_York").toISOString(),
  open: o,
  high: h,
  low: l,
  close: c,
  volume: v,
});

test("the gap finder keeps only 3% gaps above the 200-day average", () => {
  const bars = gapper();
  const found = findGaps(new Map([["ABC", bars]]), "2027-01-01");
  assert.equal(found.length, 1);
  assert.equal(found[0]?.date, "2027-01-12");
  const flat = bars.map((b, i) =>
    i === bars.length - 1 ? { ...b, open: (bars[i - 1] as Bar).close * 1.01 } : b,
  );
  assert.equal(findGaps(new Map([["ABC", flat]]), "2027-01-01").length, 0);
  const falling = series(252, (i) => 200 - i * 0.3, "2026-01-01").map((b) => ({ ...b, volume: 2e6 }));
  const last = falling.at(-1) as Bar;
  falling[falling.length - 1] = { ...last, open: (falling.at(-2) as Bar).close * 1.05 };
  assert.equal(findGaps(new Map([["XYZ", falling]]), "2026-06-01").length, 0, "below its 200-day");
});

test("a gap trade enters above the pre-market high on heavy volume, takes half at 1R, rest at breakeven", () => {
  const e = { symbol: "ABC", date: "2027-01-12", prevClose: 100, open: 105, avgVolume: 390_000 };
  // 1,000 shares a minute is the normal pace; 2x is 2,000.
  const mins = [
    minute("08:00", 104, 106, 104, 105, 5000),
    minute("09:30", 105, 105.5, 104, 105.2, 5000),
    minute("09:31", 105.2, 106.5, 105, 106.4, 5000),
    minute("09:32", 106.4, 110, 106.3, 109, 5000),
    minute("09:33", 109, 109.2, 105.5, 106, 5000),
    minute("09:34", 106, 106.2, 104, 104.5, 5000),
  ];
  const t = gradeGap(e, mins);
  assert.ok(t);
  // Fill 106 * 1.003 = 106.318; stop 104 * 0.99 = 102.96; risk 3.358; half off at +1R, rest at breakeven.
  assert.equal(t.why, "breakeven");
  const fill = 106.318;
  const risk = fill - 102.96;
  const half = ((fill + risk) * 0.997 - fill) / risk;
  const rest = (fill * 0.997 - fill) / risk;
  assert.ok(Math.abs(t.r - (half + rest) / 2) < 0.01, String(t.r));
  assert.equal(gradeGap(e, mins.slice(1)), null, "no pre-market trading, no trade");
  const thin = mins.map((m) => ({ ...m, volume: 100 }));
  assert.equal(gradeGap(e, thin), null, "never on 2x volume");
});

test("the gap test judges with the luck filter and needs enough trades", async () => {
  const win = { symbol: "A", date: "2027-01-12", r: 0.8, why: "close" as const };
  const loss = { symbol: "B", date: "2027-01-13", r: -1, why: "stop" as const };
  const few = judgeGapGo([win, loss], 5, "now");
  assert.equal(few.verdict, "too few trades");
  assert.equal(few.winRate, 50);
  const good = judgeGapGo(
    Array.from({ length: 40 }, (_, i) => (i % 4 === 0 ? loss : win)),
    60,
    "now",
  );
  assert.equal(good.verdict, "survived");
  const bad = judgeGapGo(
    Array.from({ length: 40 }, (_, i) => (i % 2 === 0 ? loss : win)),
    60,
    "now",
  );
  assert.equal(bad.verdict, "failed");
  assert.match(gapGoText(bad), /lab only, never alerts\): FAILED/);
  assert.match(gapGoText(bad), /the video claimed 64%/);
  const run = await runGapGo(new Map([["ABC", gapper()]]), "2027-01-01", async () => {
    throw new Error("no data");
  });
  assert.equal(run.events, 1);
  assert.equal(run.trades, 0);
  assert.ok(GAP_GO.maxEvents > 0);
});

// --- 3. Pre-market high trigger ---

test("the opening check names the pre-market high as the trigger", () => {
  const pre = {
    symbol: "ABC",
    today: { date: "2027-01-12", open: 100, high: 101.2, low: 99.5, close: 100.4, volume: 1e5 },
    last: 100.4,
    at: "2027-01-12T14:10:00Z",
  };
  const v = openVerdict({ p: P, pre, avgVolume: null, spyPct: null });
  assert.equal(v.trigger, 101.2);
  assert.match(
    openCheckText("ABC", "long", v, null),
    /Buy only above <b>\$101\.20<\/b>, the pre-market high/,
  );
  const s = openVerdict({
    p: { ...P, side: "short", stop: 104, target1: 92 },
    pre,
    avgVolume: null,
    spyPct: null,
  });
  assert.match(openCheckText("ABC", "short", s, null), /Short only below <b>\$99\.50<\/b>/);
  const skip = openVerdict({ p: P, pre: { ...pre, last: 94 }, avgVolume: null, spyPct: null });
  assert.equal(skip.trigger, undefined, "no trigger on a skip");
});

test("the opening check skips when waiting for the trigger risks more than it can make", () => {
  const at = (high: number, low: number, last: number) => ({
    symbol: "ABC",
    today: { date: "2027-01-12", open: 100, high, low, close: last, volume: 1e5 },
    last,
    at: "2027-01-12T14:10:00Z",
  });
  const ask = (p: Proposal, pre: ReturnType<typeof at>) =>
    openVerdict({ p, pre, avgVolume: null, spyPct: null });
  // Entry up to 100, stop 95, target 110: from 103 it risks 8 to make 7.
  const high = ask(P, at(103, 99.5, 100.4));
  assert.equal(high.verdict, "skip");
  assert.match(high.reasons[0] ?? "", /pre-market high \$103\.00 the trade risks \$8\.00 to make \$7\.00/);
  assert.equal(high.trigger, undefined);
  // From 102 it risks 7 to make 8: still good, and it says the price is past the plan.
  const near = ask(P, at(102, 99.5, 100.4));
  assert.equal(near.verdict, "still good");
  assert.ok(near.reasons.some((r) => /past the plan's entry \$100\.00/.test(r)));
  // Inside the plan nothing changes.
  assert.deepEqual(ask(P, at(99.8, 99.1, 99.5)).reasons, ["price $99.50 vs entry $100.00"]);
  const short = { ...P, side: "short" as const, stop: 104, target1: 92 };
  assert.equal(ask(short, at(101, 97, 98.8)).verdict, "skip");
});

// --- 4. Wait-for-the-open test ---

test("the wait copy ignores minutes before 10:05 New York and keeps a running record", () => {
  const plan = { ...P, shares: 10, entryLow: 100, entryHigh: 100.5 };
  const mins = [
    {
      t: zonedInstant("2027-01-12", "09:46", "America/New_York").toISOString(),
      open: 100,
      high: 100.4,
      low: 99.8,
      close: 100.2,
    },
    {
      t: zonedInstant("2027-01-12", "09:50", "America/New_York").toISOString(),
      open: 100.2,
      high: 111,
      low: 100.1,
      close: 110,
    },
    {
      t: zonedInstant("2027-01-12", "10:06", "America/New_York").toISOString(),
      open: 110,
      high: 110.5,
      low: 109,
      close: 110,
    },
  ];
  const outBy = zonedInstant("2027-01-12", "15:45", "America/New_York");
  const costs = { slippageBps: 0, commissionPerShare: 0 };
  assert.equal(waitR("p1", plan, mins, "2027-01-12", outBy, costs), 0, "it opened past the range by 10:05");
  const ledger = new Ledger(":memory:");
  for (let i = 0; i < 4; i++) saveWait(ledger, `p${i}`, 1, 0.5);
  assert.equal(waitLine(waitRecord(ledger)), null, "quiet before 5 trades");
  saveWait(ledger, "p9", -1, 0);
  assert.match(
    waitLine(waitRecord(ledger)) ?? "",
    /5 day trades: current start \+3\.00R, waiting \+2\.00R \(too early/,
  );
  ledger.close();
});

test("the current start of a morning plan is graded on the same minutes, from the 9:30 open", () => {
  const plan = { ...P, shares: 10, entryLow: 100, entryHigh: 100.5 };
  const at = (hm: string) => zonedInstant("2027-01-12", hm, "America/New_York").toISOString();
  const mins = [
    // Pre-market: a dip to the stop that a morning plan never trades.
    { t: at("08:00"), open: 96, high: 96, low: 94, close: 95 },
    // The open fills inside the range and target 1 comes first; then the stop.
    { t: at("09:30"), open: 100.2, high: 111, low: 100, close: 110 },
    { t: at("09:31"), open: 110, high: 110.5, low: 94, close: 94 },
  ];
  const outBy = zonedInstant("2027-01-12", "15:45", "America/New_York");
  const costs = { slippageBps: 0, commissionPerShare: 0 };
  const r = openR("p1", plan, mins, "2027-01-12", outBy, costs);
  // Half out at 110, half stopped at 95, from a 100.2 fill: a small win in true order. The daily bar's
  // worst case, which can't tell the order, would call the whole day a stop.
  assert.ok(r > 0, `got ${r}`);
  assert.equal(
    openR("p1", plan, mins.slice(0, 1), "2027-01-12", outBy, costs),
    0,
    "no minutes from the open",
  );
});

// --- 5. End-of-day scorecard ---

test("the scorecard counts fills, wins, total R, and what you took", () => {
  const idea = (
    symbol: string,
    r: number,
    status: "close" | "stop" | "no_fill" | "target1",
    taken: boolean,
  ) => ({
    p: { symbol, side: "long" as const },
    worst: { status, r },
    taken,
  });
  const card = dayScorecard([
    idea("AAA", 1.5, "target1", true),
    idea("BBB", -1, "stop", false),
    idea("CCC", 0, "no_fill", false),
    idea("DDD", 0.4, "close", true),
  ]);
  assert.match(card ?? "", /All alerts: 3 filled of 4, 2 won \(67%\), total \+0\.90R/);
  assert.match(card ?? "", /You took: 2 filled of 2, 2 won \(100%\), total \+1\.90R/);
  assert.match(card ?? "", /Best AAA \+1\.50R; worst BBB -1\.00R/);
  assert.equal(dayScorecard([]), null);
  assert.match(dayScorecard([idea("AAA", 0, "no_fill", false)]) ?? "", /none marked as taken/);
});

test("a symbol with < or & can't break the HTML of an exit cue or an opening check", () => {
  const odd = { ...P, symbol: "AT&T<B>" };
  assert.match(cueText("stop", odd, 94), /<b>AT&amp;T&lt;B&gt;<\/b>/);
  const text = openCheckText("AT&T<B>", "long", { verdict: "skip", reasons: ["gap < 1%"] }, null);
  assert.match(text, /skip AT&amp;T&lt;B&gt;<\/b>/);
  assert.match(text, /gap &lt; 1%/);
  assert.doesNotMatch(text, /AT&T/);
});

test("the one-time cleanup drops cash-fund trades with a stop cents away, and nothing else", () => {
  const ledger = new Ledger(":memory:");
  const fund = { ...P, id: "shv", symbol: "SHV", entryLow: 110.17, entryHigh: 110.18, stop: 110.15 };
  ledger.addProposal(fund, 100, "shadow");
  ledger.addProposal({ ...P, id: "stock" }, 10, "shadow");
  saveWait(ledger, "shv", -13.5, -13.5);
  saveWait(ledger, "stock", 1, 0.5);
  saveWait(ledger, "gone", -2, -2); // its idea is no longer in the ledger: kept
  assert.equal(dropTightStops(ledger), 1);
  assert.deepEqual(Object.keys(waitRecord(ledger).trades).sort(), ["gone", "stock"]);
  assert.deepEqual(waitRecord(ledger).trades.stock, [1, 0.5], "the numbers are untouched");
  // It runs once: a trade saved later is left alone by a second call.
  saveWait(ledger, "shv", -13.5, -13.5);
  assert.equal(dropTightStops(ledger), 0);
  assert.ok("shv" in waitRecord(ledger).trades);
  ledger.close();
});
