import assert from "node:assert/strict";
import { test } from "node:test";
import { nextTradingDay } from "../src/core/calendar.ts";
import { Ledger } from "../src/core/db.ts";
import { checkAlertRequest, GuardError } from "../src/core/guard.ts";
import { type ButtonDesk, sendAlerts, splitCaption } from "../src/notify/buttons.ts";
import { alertCard, cardPng, cardSvg, followPng, followSvg } from "../src/notify/card.ts";
import { CAPTION_MAX, Telegram } from "../src/notify/telegram.ts";
import { botParams, CONFIG, series } from "./helpers.ts";

const BARS = series(80, (i) => 50 + i * 0.3);
const IDEA = {
  id: "2024-04-19:XYZ:r@x",
  runId: "r",
  recipeId: "r@x",
  agent: "rico",
  symbol: "XYZ",
  side: "long" as const,
  basedOn: BARS.at(-1)?.date ?? "",
  entryLow: 74.1,
  entryHigh: 74.4,
  stop: 73.2,
  target1: 76.2,
  target2: 77.1,
  atr: 1,
  lastClose: 73.7,
  avgVolume: 1e7,
  score: 1,
  why: "test",
};

test("the card names the ticker, direction, desk member, levels, hold and valid date", () => {
  const svg = cardSvg(alertCard(IDEA, BARS, CONFIG));
  for (const text of [
    "XYZ",
    "BUY",
    ">Rico<",
    "ENTRY 74.10–74.40",
    "STOP 73.20",
    "TARGET 1 76.20",
    "TARGET 2 77.10",
    "Day trade · out by 1:45 PM MT",
    "paper only",
  ])
    assert.ok(svg.includes(text), `card lacks "${text}"`);
  assert.match(svg, /Valid \w{3},? \w{3} \d+ only/);
  assert.doesNotMatch(svg, />TEST</);
  assert.match(cardSvg(alertCard(IDEA, BARS, CONFIG, true)), />TEST</);
  // The app's colors: navy background, stop orange, targets green.
  assert.match(svg, /fill="#0a1128"/);
  assert.match(svg, /fill="#f08038"[^>]*\/>\s*<text[^>]*>STOP/);
  assert.match(svg, /fill="#30c088"[^>]*\/>\s*<text[^>]*>TARGET 1/);
});

test("the card shows the score as a meter and the likely range as a band", () => {
  const svg = cardSvg(
    alertCard(IDEA, BARS, CONFIG, false, { score: 7.5, range: { days: 5, low: 70.1, high: 78.9 } }),
  );
  assert.ok(svg.includes(">SCORE<"));
  assert.match(svg, />7\.50<tspan[^>]*>\/10</);
  // Seven full steps and one half step in green.
  assert.equal((svg.match(/width="22.0" height="12" rx="3" fill="#30c088"/g) ?? []).length, 7);
  assert.ok(svg.includes('width="11.0" height="12" rx="3" fill="#30c088"'));
  assert.ok(svg.includes("Likely 5-day range 70.10–78.90"));
  const plain = cardSvg(alertCard(IDEA, BARS, CONFIG));
  assert.ok(!plain.includes(">SCORE<"));
  assert.ok(!plain.includes("Likely 5-day range"));
});

test("a short card reads SHORT, and the follow-up cards are green for a win and orange for a stop", () => {
  assert.ok(cardSvg(alertCard({ ...IDEA, side: "short" }, BARS, CONFIG)).includes("SHORT ▼"));
  const base = { symbol: "XYZ", side: "long" as const, fill: 74.2, exit: 76.2, day: "Tue, Dec 15" };
  const win = followSvg({ ...base, kind: "target", r: 1.52 });
  assert.ok(win.includes("TARGET HIT") && win.includes("+1.52R") && win.includes("Filled 74.20 · out 76.20"));
  assert.match(win, /fill="#30c088"[^>]*>TARGET HIT/);
  const loss = followSvg({ ...base, kind: "stop", r: -1, exit: 73.2 });
  assert.ok(loss.includes("STOPPED OUT") && loss.includes("-1.00R"));
  assert.match(loss, /fill="#f08038"[^>]*>STOPPED OUT/);
  const png = followPng({ ...base, kind: "target", r: 1.52 });
  assert.deepEqual([...png.slice(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
});

test("the card renders to a PNG", () => {
  const png = cardPng(alertCard(IDEA, BARS, CONFIG));
  assert.deepEqual([...png.slice(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
  assert.ok(png.length > 10_000);
});

test("an alert is valid on the next weekday after the day it was planned on", () => {
  assert.equal(nextTradingDay("2026-12-11"), "2026-12-14"); // Friday to Monday
  assert.equal(nextTradingDay("2026-12-14"), "2026-12-15");
  assert.equal(nextTradingDay("2026-12-24"), "2026-12-28"); // over Christmas
});

test("only sendPhoto and sendMessage may POST, and only to Telegram", () => {
  assert.equal(
    checkAlertRequest("https://api.telegram.org/bot1:x/sendPhoto", "POST").host,
    "api.telegram.org",
  );
  assert.throws(() => checkAlertRequest("https://api.telegram.org/bot1:x/getUpdates", "POST"), GuardError);
  assert.throws(() => checkAlertRequest("https://api.telegram.org/bot1:x/sendDocument", "POST"), GuardError);
  assert.throws(() => checkAlertRequest("https://example.com/bot1:x/sendPhoto", "POST"), GuardError);
});

test("a long alert keeps every line: the caption holds what fits, the rest follows", () => {
  const text = Array.from({ length: 40 }, (_, i) => `line ${i} ${"x".repeat(40)}`).join("\n");
  const { caption, rest } = splitCaption(text);
  assert.ok(caption.length <= CAPTION_MAX);
  assert.ok(caption.endsWith("(more below)"));
  assert.equal(`${caption.replace("\n(more below)", "")}\n${rest}`, text);
  assert.deepEqual(splitCaption("short"), { caption: "short", rest: "" });
});

test("an alert with a card goes as a photo with its buttons; a card failure falls back to text", async () => {
  const calls: { method: string; post: boolean; params: URLSearchParams }[] = [];
  let id = 1;
  const bot = new Telegram("1:x", async (url, init) => {
    const parsed = checkAlertRequest(url, init?.method);
    calls.push({
      method: parsed.pathname.split("/").at(-1) ?? "",
      post: init?.method === "POST",
      params: botParams(url, init),
    });
    return new Response(JSON.stringify({ ok: true, result: { message_id: id++ } }));
  });
  const ledger = new Ledger(":memory:");
  const desk: ButtonDesk = { ledger, bot, chatId: "42" };
  const alert = {
    id: `alert:${IDEA.id}`,
    proposalId: IDEA.id,
    shares: 1,
    riskDollars: 1,
    outBy: "13:45",
    text: "BUY XYZ",
    createdAt: "",
  };
  const png = cardPng(alertCard(IDEA, BARS, CONFIG));
  assert.deepEqual(await sendAlerts(desk, [alert], async () => png), { sent: 1, errors: [] });
  assert.equal(calls[0]?.method, "sendPhoto");
  assert.ok(calls[0]?.post);
  assert.equal(calls[0]?.params.get("caption"), "BUY XYZ");
  assert.match(calls[0]?.params.get("reply_markup") ?? "", /Paper trade it.*Pass.*Kill switch/);
  assert.deepEqual(ledger.alertMessage("42", 1), { alertId: alert.id, kind: "alert" });

  const r = await sendAlerts(desk, [alert], async () => {
    throw new Error("no data");
  });
  assert.equal(r.sent, 1);
  assert.match(r.errors[0] ?? "", /no chart card/);
  assert.equal(calls.at(-1)?.method, "sendMessage");
});
