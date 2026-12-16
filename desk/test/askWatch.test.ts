import assert from "node:assert/strict";
import { test } from "node:test";
import { sessionTradedOn } from "../src/core/calendar.ts";
import { Ledger } from "../src/core/db.ts";
import { type AlertInit, checkAlertRequest } from "../src/core/guard.ts";
import type { Alert, Bar, Proposal } from "../src/core/types.ts";
import { deskState } from "../src/flow/state.ts";
import { runStockChecks } from "../src/flow/stockChecks.ts";
import {
  answers,
  askQueue,
  lastScores,
  parseTicker,
  queueAsk,
  unwatch,
  WATCH,
  watch,
  watchList,
} from "../src/flow/watchList.ts";
import { type ButtonDesk, handleUpdates } from "../src/notify/buttons.ts";
import { Telegram, type TgUpdate } from "../src/notify/telegram.ts";
import { appFeed } from "../src/report/app.ts";
import { checkText, stockCheck } from "../src/report/stockCheck.ts";
import { botParams, CONFIG, series } from "./helpers.ts";

const NOW = new Date("2024-07-15T20:00:00Z");
const UP = series(250, (i) => 50 + i * 0.2);
const DOWN = series(250, (i) => 120 - i * 0.2);
const NOWHERE = "/nonexistent/catalysts.json";
const PLAN: Proposal = {
  id: "x",
  runId: "r",
  recipeId: "rico",
  agent: "rico",
  symbol: "X",
  side: "long",
  basedOn: "2024-07-12",
  entryLow: 10,
  entryHigh: 10.2,
  stop: 9.5,
  target1: 11.6,
  target2: 13,
  atr: 0.5,
  lastClose: 10,
  avgVolume: 2e6,
  score: 1,
  why: "",
};
const ALERT0: Alert = {
  id: "a",
  proposalId: "x",
  shares: 10,
  riskDollars: 50,
  outBy: "13:45",
  text: "DAY TRADE",
  createdAt: "2024-07-15T12:00:00Z",
};

function opts(ledger: Ledger, data: Map<string, Bar[]>, sent: string[] | null, config = CONFIG) {
  return {
    ledger,
    config,
    recipes: [],
    bars: async (symbol: string) => {
      const b = data.get(symbol);
      if (!b) throw new Error(`no data for ${symbol}`);
      return b;
    },
    send: sent
      ? async (text: string) => {
          sent.push(text);
        }
      : null,
    now: NOW,
    catalystsPath: NOWHERE,
  };
}

test("a stock check reads trend, momentum, news and risk into a score out of 10", () => {
  const up = stockCheck("UP", UP);
  const down = stockCheck("DOWN", DOWN);
  assert.ok(up && down);
  assert.ok(up.score > 5, `uptrend scored ${up.score}`);
  assert.ok(down.score < 5, `downtrend scored ${down.score}`);
  assert.ok(up.parts.trend.value > 0 && down.parts.trend.value < 0);
  assert.ok(up.score >= 0 && up.score <= 10);
  assert.equal(up.setup, null, "no strategies passed, so no setup");
  assert.equal(stockCheck("NEW", UP.slice(-20)), null, "too little history");
  const text = checkText(up);
  assert.match(text, /^UP: \d+\.\d\d out of 10/);
  assert.match(text, /No setup now/);
  assert.match(text, /Paper only, not advice/);
});

test("an earnings report days away counts against the news part", () => {
  const calm = stockCheck("UP", UP) as NonNullable<ReturnType<typeof stockCheck>>;
  const soon = stockCheck("UP", UP, [], { earningsInDays: 2 }) as typeof calm;
  assert.ok(soon.parts.news.value < calm.parts.news.value);
  assert.ok(soon.score < calm.score);
});

test("tickers are read the way people type them", () => {
  assert.equal(parseTicker("$tsla"), "TSLA");
  assert.equal(parseTicker("brk-b"), "BRK.B");
  assert.equal(parseTicker("btc/usd"), "BTC/USD");
  assert.equal(parseTicker("hello world"), null);
  assert.equal(parseTicker("TOOLONG"), null);
});

test("an /ask is answered on the next run, kept for the app and cleared from the queue", async () => {
  const ledger = new Ledger(":memory:");
  queueAsk(ledger, "UP");
  queueAsk(ledger, "GONE");
  const sent: string[] = [];
  const run = await runStockChecks(opts(ledger, new Map([["UP", UP]]), sent));
  assert.deepEqual(run.answered, ["UP"]);
  assert.equal(run.failed.length, 1);
  assert.deepEqual(askQueue(ledger), []);
  assert.equal(answers(ledger)[0]?.symbol, "UP");
  assert.ok(sent.some((t) => t.startsWith("UP: ")));
  assert.ok(sent.some((t) => t.startsWith("I couldn't check GONE")));
});

test("an /ask whose answer can't be sent stays queued for the next run", async () => {
  const ledger = new Ledger(":memory:");
  queueAsk(ledger, "UP");
  const o = {
    ...opts(ledger, new Map([["UP", UP]]), null),
    send: async () => {
      throw new Error("offline");
    },
  };
  const run = await runStockChecks(o);
  assert.deepEqual(run.answered, []);
  assert.deepEqual(askQueue(ledger), ["UP"]);
});

test("a watched stock pings when its score moves enough, and the ping counts as an alert", async () => {
  const ledger = new Ledger(":memory:");
  assert.deepEqual(watch(ledger, ["SWING"]), { added: ["SWING"], full: false });
  const sent: string[] = [];
  const first = await runStockChecks(opts(ledger, new Map([["SWING", UP]]), sent));
  assert.deepEqual(first.pinged, [], "the first check only sets the starting score");
  assert.equal(sent.length, 0);
  const start = lastScores(ledger).SWING as number;
  assert.equal(answers(ledger).length, 0, "watch checks don't crowd out /ask answers");

  const second = await runStockChecks(opts(ledger, new Map([["SWING", DOWN]]), sent));
  assert.deepEqual(second.pinged, ["SWING"]);
  assert.match(sent[0] ?? "", /^👀 WATCH LIST: SWING score down/);
  assert.ok(Math.abs((lastScores(ledger).SWING as number) - start) >= WATCH.moveBy);
  assert.equal(deskState(ledger, CONFIG, "", NOW).alertsToday, 1);
});

test("watch pings are held back once the daily alert limit is used", async () => {
  const ledger = new Ledger(":memory:");
  watch(ledger, ["SWING"]);
  const full = { ...CONFIG, risk: { ...CONFIG.risk, maxAlertsPerDay: 0 } };
  const sent: string[] = [];
  await runStockChecks(opts(ledger, new Map([["SWING", UP]]), sent, full));
  const run = await runStockChecks(opts(ledger, new Map([["SWING", DOWN]]), sent, full));
  assert.deepEqual(run.held, ["SWING"]);
  assert.equal(sent.length, 0);
});

test("watch pings count the real alerts already sent today toward the daily limit", async () => {
  const ledger = new Ledger(":memory:");
  watch(ledger, ["SWING"]);
  const sent: string[] = [];
  await runStockChecks(opts(ledger, new Map([["SWING", UP]]), sent));
  // NOW is Monday 2024-07-15: the morning's alerts were planned from Friday 2024-07-12's close.
  assert.equal(sessionTradedOn("2024-07-15"), "2024-07-12");
  assert.equal(sessionTradedOn("2024-07-13"), "2024-07-12", "a Saturday looks at Monday's plans");
  for (let i = 0; i < CONFIG.risk.maxAlertsPerDay; i++) {
    const p = { ...PLAN, id: `2024-07-12:S${i}:rico@x`, symbol: `S${i}` };
    ledger.addProposal(p, 10, "alerted");
    ledger.addAlert({ ...ALERT0, id: `alert:${p.id}`, proposalId: p.id });
  }
  const run = await runStockChecks(opts(ledger, new Map([["SWING", DOWN]]), sent));
  assert.deepEqual(run.held, ["SWING"], "the limit is already used by real alerts");
  assert.deepEqual(run.pinged, []);
  assert.equal(sent.length, 0);
});

test("the watch list has a size limit, no repeats, and unwatch", () => {
  const ledger = new Ledger(":memory:");
  watch(ledger, ["AAA", "BBB"]);
  assert.deepEqual(watch(ledger, ["AAA"]).added, []);
  const many = Array.from(
    { length: WATCH.maxSymbols },
    (_, i) => `S${String.fromCharCode(65 + (i % 26))}${i}`,
  );
  assert.equal(watch(ledger, many).full, true);
  assert.equal(watchList(ledger).length, WATCH.maxSymbols);
  assert.equal(unwatch(ledger, "AAA"), true);
  assert.equal(unwatch(ledger, "AAA"), false);
});

test("the public app feed never lists the stocks asked about or watched", async () => {
  const ledger = new Ledger(":memory:");
  queueAsk(ledger, "ASKED");
  watch(ledger, ["WATCHED"]);
  await runStockChecks(
    opts(
      ledger,
      new Map([
        ["ASKED", UP],
        ["WATCHED", UP],
      ]),
      null,
    ),
  );
  assert.equal(answers(ledger)[0]?.symbol, "ASKED", "kept in the private ledger");
  const feed = appFeed({
    ideas: [],
    graded: [],
    tickets: [],
    config: CONFIG,
    spy: null,
    ivan: [],
    market: null,
    bars: new Map(),
    now: NOW,
  });
  const text = JSON.stringify(feed);
  assert.doesNotMatch(text, /ASKED|WATCHED/);
  assert.deepEqual(feed.watch, { moveBy: WATCH.moveBy, maxPerDay: WATCH.maxPerDay, max: WATCH.maxSymbols });
});

// Telegram commands, through a fake bot.
const ME = "42";
function fakeDesk() {
  const ledger = new Ledger(":memory:");
  const texts: string[] = [];
  const queue: TgUpdate[] = [];
  let id = 1;
  const fetcher = async (url: string, init?: AlertInit): Promise<Response> => {
    const parsed = checkAlertRequest(url, init?.method);
    const method = parsed.pathname.split("/").at(-1);
    let result: unknown = true;
    if (method === "sendMessage") {
      texts.push(botParams(url, init).get("text") ?? "");
      result = { message_id: 500 + texts.length };
    }
    if (method === "getUpdates") {
      const offset = Number(parsed.searchParams.get("offset") ?? 0);
      result = queue.filter((u) => u.update_id >= offset);
    }
    return new Response(JSON.stringify({ ok: true, result }));
  };
  const desk: ButtonDesk = { ledger, bot: new Telegram("1:x", fetcher), chatId: ME };
  const say = async (text: string) => {
    queue.push({
      update_id: id++,
      message: { message_id: id, chat: { id: Number(ME), type: "private" }, text },
    });
    return handleUpdates(desk);
  };
  return { ledger, texts, say };
}

test("/ask, /watch, /unwatch and /watchlist work from Telegram", async () => {
  const { ledger, texts, say } = fakeDesk();
  await say("/ask tsla");
  assert.deepEqual(askQueue(ledger), ["TSLA"]);
  assert.match(texts.at(-1) ?? "", /I'll check TSLA on the desk's next run/);

  await say("/watch TSLA $nvda");
  assert.deepEqual(watchList(ledger), ["TSLA", "NVDA"]);
  assert.match(texts.at(-1) ?? "", /Watching TSLA, NVDA/);

  await say("/watchlist");
  assert.match(texts.at(-1) ?? "", /Watching 2 of 20: TSLA, NVDA/);

  await say("/unwatch tsla");
  assert.deepEqual(watchList(ledger), ["NVDA"]);

  await say("/ask what is this");
  assert.match(texts.at(-1) ?? "", /Send just the ticker/);
  assert.deepEqual(askQueue(ledger), ["TSLA"]);

  await say("/ask 123");
  assert.match(texts.at(-1) ?? "", /doesn't look like a ticker/);

  await say("/help");
  assert.match(texts.at(-1) ?? "", /\/ask TSLA/);
});
