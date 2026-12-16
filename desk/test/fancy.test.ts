import assert from "node:assert/strict";
import { test } from "node:test";
import { Ledger } from "../src/core/db.ts";
import { checkAlertRequest } from "../src/core/guard.ts";
import { type ButtonDesk, handleUpdates, sendAlert, sendAlerts } from "../src/notify/buttons.ts";
import { alertCaption, followCaption, html, linkRow } from "../src/notify/fancy.ts";
import { QUICK_REPLIES } from "../src/notify/quickTaps.ts";
import { CAPTION_MAX, Telegram, type TgUpdate } from "../src/notify/telegram.ts";
import { botParams } from "./helpers.ts";

const P = {
  symbol: "AAPL",
  side: "long" as const,
  agent: "rico",
  entryLow: 189.5,
  entryHigh: 190,
  target1: 196,
  stop: 187,
  why: "Broke out of a 20-day range on twice the usual volume & held it.",
};

test("the caption puts the numbers first, in bold, with an icon on each line", () => {
  const c = alertCaption({
    p: P,
    score: 8,
    range: { days: 5, low: 185, high: 198.4 },
    hold: "Out by 1:45 PM MT",
  });
  const lines = c.split("\n");
  assert.equal(lines[0], "🟢 <b>AAPL · BUY</b> · score <b>8/10</b>");
  assert.equal(lines[1], "💵 Buy near <b>$190.00</b>");
  assert.equal(lines[2], "🎯 Sell at <b>$196.00</b>");
  assert.equal(lines[3], "🛑 Out at <b>$187.00</b>");
  assert.equal(lines[4], "📏 Likely 5-day range $185.00–$198.40");
  assert.equal(lines[5], "💡 <i>Broke out of a 20-day range on twice the usual volume &amp; held it.</i>");
  assert.equal(lines[6], "⏰ Out by 1:45 PM MT · paper only");
});

test("a short caption says sell short and buy back; a score with a fraction shows two places", () => {
  const c = alertCaption({ p: { ...P, side: "short", entryLow: 122, target1: 100, stop: 133 }, score: 9.56 });
  assert.match(c, /^🟣 <b>AAPL · SHORT<\/b> · score <b>9\.56\/10<\/b>/);
  assert.ok(c.includes("💵 Sell short near <b>$122.00</b>"));
  assert.ok(c.includes("🎯 Buy back at <b>$100.00</b>"));
  assert.ok(!c.includes("📏"));
});

test("a long why is cut so the caption always fits Telegram's limit", () => {
  const c = alertCaption({ p: { ...P, why: "word ".repeat(600) }, score: 5 });
  assert.ok(c.length <= CAPTION_MAX);
  assert.match(c, /…<\/i>/);
  assert.equal(html("<a & b>"), "&lt;a &amp; b&gt;");
});

test("follow-up captions: a target is a win, a stop is the plan, anything else sends nothing", () => {
  const o = {
    proposalId: "x",
    order: "both" as never,
    tradeDate: "2026-12-15",
    fill: 190,
    exit: 196,
    pnl: 1,
  };
  assert.match(
    followCaption(P, { ...o, status: "target1", r: 1.5 }) ?? "",
    /🎯 <b>AAPL hit its target<\/b>.*\n✅ <b>\+1\.50R<\/b>/,
  );
  assert.match(
    followCaption(P, { ...o, status: "stop", r: -1 }) ?? "",
    /🛑 <b>AAPL was stopped out<\/b>[\s\S]*-1\.00R/,
  );
  assert.equal(followCaption(P, { ...o, status: "no_fill", r: 0 }), null);
  assert.deepEqual(linkRow(null), [["📋 Details", "details"]]);
  assert.deepEqual(linkRow("https://x.github.io/T/app/#idea/1", false), [
    { text: "📱 Open card", url: "https://x.github.io/T/app/#idea/1" },
  ]);
});

function setup() {
  const calls: { method: string; post: boolean; params: URLSearchParams }[] = [];
  const queue: TgUpdate[] = [];
  let id = 100;
  const bot = new Telegram("1:x", async (url, init) => {
    const parsed = checkAlertRequest(url, init?.method);
    const method = parsed.pathname.split("/").at(-1) ?? "";
    calls.push({ method, post: init?.method === "POST", params: botParams(url, init) });
    const result = method === "getUpdates" ? queue.splice(0) : { message_id: id++ };
    return new Response(JSON.stringify({ ok: true, result }));
  });
  const ledger = new Ledger(":memory:");
  const desk: ButtonDesk = { ledger, bot, chatId: "42" };
  return { calls, queue, ledger, desk };
}

const ALERT = {
  id: "alert:2026-12-14:AAPL:rico@1",
  proposalId: "2026-12-14:AAPL:rico@1",
  shares: 10,
  riskDollars: 30,
  outBy: "13:45",
  text: "AAPL Buy 8/10: buy $190.00 ...\n\nDetails:\nthe full alert",
  createdAt: "",
};
const FANCY = { html: "🟢 <b>AAPL · BUY</b>", link: "https://x.github.io/T/app/#idea/a" };
const PNG = new Uint8Array([137, 80, 78, 71]);

test("a fancy alert goes as a photo with an HTML caption and two rows of buttons", async () => {
  const { desk, calls } = setup();
  assert.deepEqual(
    await sendAlerts(
      desk,
      [ALERT],
      async () => PNG,
      async () => FANCY,
    ),
    { sent: 1, errors: [] },
  );
  const photo = calls.find((c) => c.method === "sendPhoto");
  assert.equal(photo?.params.get("caption"), FANCY.html);
  assert.equal(photo?.params.get("parse_mode"), "HTML");
  const rows = JSON.parse(photo?.params.get("reply_markup") ?? "{}").inline_keyboard;
  assert.deepEqual(
    rows[0].map((b: { text: string }) => b.text),
    ["Paper trade it", "Pass", "Kill switch"],
  );
  assert.deepEqual(rows[1], [
    { text: "📱 Open card", url: FANCY.link },
    { text: "📋 Details", callback_data: "details" },
  ]);
});

test("without a card a fancy alert goes as an HTML message; a caption that fails falls back to plain", async () => {
  const { desk, calls } = setup();
  await sendAlert(desk, ALERT.id, ALERT.text, null, FANCY);
  assert.equal(calls[0]?.method, "sendMessage");
  assert.equal(calls[0]?.params.get("parse_mode"), "HTML");
  const r = await sendAlerts(desk, [ALERT], undefined, async () => {
    throw new Error("no bars");
  });
  assert.equal(r.sent, 1);
  assert.match(r.errors[0] ?? "", /plain caption/);
  assert.equal(calls.at(-1)?.params.get("text"), ALERT.text);
  assert.equal(calls.at(-1)?.params.get("parse_mode"), null);
});

test("Details sends the alert's full text, and a tap keeps the Open card row under the alert", async () => {
  const { desk, calls, queue, ledger } = setup();
  ledger.addAlert(ALERT);
  await sendAlert(desk, ALERT.id, ALERT.text, PNG, FANCY);
  const markup = JSON.parse(calls[0]?.params.get("reply_markup") ?? "{}");
  const message = { message_id: 100, chat: { id: 42, type: "private" }, reply_markup: markup };
  queue.push({ update_id: 1, callback_query: { id: "t1", from: { id: 42 }, data: "details", message } });
  assert.deepEqual(await handleUpdates(desk), ["details for AAPL"]);
  assert.equal(calls.find((c) => c.method === "sendMessage")?.params.get("text"), ALERT.text);

  queue.push({ update_id: 2, callback_query: { id: "t2", from: { id: 42 }, data: "take", message } });
  await handleUpdates(desk);
  const edit = calls.find((c) => c.method === "editMessageReplyMarkup");
  const rows = JSON.parse(edit?.params.get("reply_markup") ?? "{}").inline_keyboard;
  assert.match(rows[0][0].text, /Paper traded/);
  assert.equal(rows[1][0].url, FANCY.link);
  assert.ok(QUICK_REPLIES.details);
});
