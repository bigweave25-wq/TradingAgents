import assert from "node:assert/strict";
import { test } from "node:test";
import { Ledger } from "../src/core/db.ts";
import { type AlertInit, checkAlertRequest } from "../src/core/guard.ts";
import type { Alert } from "../src/core/types.ts";
import { killSwitchOn, resumeDesk } from "../src/flow/state.ts";
import {
  BRIDGE_KILL_LINE,
  type ButtonDesk,
  handleUpdates,
  parseFill,
  sendAlert,
  sendAlerts,
  TEST_ALERT_ID,
} from "../src/notify/buttons.ts";
import { QUICK_REPLIES } from "../src/notify/quickTaps.ts";
import { Telegram, type TgUpdate } from "../src/notify/telegram.ts";
import { botParams } from "./helpers.ts";

const ME = "42";
const STRANGER = 999;

/** A fake Telegram: records every call, hands out message IDs and serves queued updates once. */
function fakeTelegram() {
  const calls: { method: string; params: URLSearchParams }[] = [];
  const queue: TgUpdate[] = [];
  let nextMessage = 100;
  const fetcher = async (url: string, init?: AlertInit): Promise<Response> => {
    const parsed = checkAlertRequest(url, init?.method);
    const method = parsed.pathname.split("/").at(-1) as string;
    calls.push({ method, params: botParams(url, init) });
    let result: unknown = true;
    if (method === "sendMessage") result = { message_id: nextMessage++ };
    if (method === "getMe") result = { username: "desk_bot" };
    if (method === "getUpdates") {
      const offset = Number(parsed.searchParams.get("offset") ?? 0);
      result = queue.filter((u) => u.update_id >= offset);
    }
    return new Response(JSON.stringify({ ok: true, result }));
  };
  return { bot: new Telegram("1:x", fetcher), calls, queue };
}

function setup() {
  const ledger = new Ledger(":memory:");
  const tg = fakeTelegram();
  const desk: ButtonDesk = { ledger, bot: tg.bot, chatId: ME };
  return { ledger, desk, ...tg };
}

const ALERT: Alert = {
  id: "alert:2024-07-12:AAPL:rico-breakout-long@abc123",
  proposalId: "2024-07-12:AAPL:rico-breakout-long@abc123",
  shares: 10,
  riskDollars: 50,
  outBy: "13:45",
  text: "DAY TRADE (paper) from Rico\nBUY AAPL between $1.00 and $1.10",
  createdAt: "2024-07-15T12:00:00Z",
};

let updateId = 1;
const tap = (messageId: number, data: string, chatId = Number(ME)): TgUpdate => ({
  update_id: updateId++,
  callback_query: {
    id: `tap${updateId}`,
    from: { id: chatId },
    data,
    message: { message_id: messageId, chat: { id: chatId, type: "private" } },
  },
});
const reply = (replyTo: number, text: string, chatId = Number(ME)): TgUpdate => ({
  update_id: updateId++,
  message: {
    message_id: 1,
    chat: { id: chatId, type: "private" },
    text,
    reply_to_message: { message_id: replyTo },
  },
});

test("each alert goes out with the three buttons", async () => {
  const { desk, calls, ledger } = setup();
  assert.deepEqual(await sendAlerts(desk, [ALERT]), { sent: 1, errors: [] });
  const sent = calls.find((c) => c.method === "sendMessage");
  assert.equal(sent?.params.get("text"), ALERT.text);
  const markup = JSON.parse(sent?.params.get("reply_markup") ?? "{}");
  assert.deepEqual(
    markup.inline_keyboard[0].map((b: { text: string; callback_data: string }) => [b.text, b.callback_data]),
    [
      ["Paper trade it", "take"],
      ["Pass", "pass"],
      ["Kill switch", "kill"],
    ],
  );
  assert.deepEqual(ledger.alertMessage(ME, 100), { alertId: ALERT.id, kind: "alert" });
});

test("Paper trade it logs the tap and shows it on the alert", async () => {
  const { desk, ledger, calls, queue } = setup();
  ledger.addAlert(ALERT);
  await sendAlerts(desk, [ALERT]);
  queue.push(tap(100, "take"));
  assert.deepEqual(await handleUpdates(desk), ["you paper traded AAPL"]);
  assert.equal(ledger.userAction(ALERT.id)?.action, "paper_trade");
  const edit = calls.find((c) => c.method === "editMessageReplyMarkup");
  assert.match(edit?.params.get("reply_markup") ?? "", /Paper traded/);
  assert.ok(calls.some((c) => c.method === "answerCallbackQuery"));
  assert.equal(ledger.getState("kill_switch"), null);
});

test("Pass logs the tap, asks why, and saves the reply as the note", async () => {
  const { desk, ledger, calls, queue } = setup();
  await sendAlerts(desk, [ALERT]);
  queue.push(tap(100, "pass"));
  assert.deepEqual(await handleUpdates(desk), ["you passed on AAPL"]);
  const ask = calls.filter((c) => c.method === "sendMessage").at(-1);
  assert.match(ask?.params.get("text") ?? "", /few words why/);
  assert.match(ask?.params.get("reply_markup") ?? "", /force_reply/);
  assert.deepEqual(ledger.alertMessage(ME, 101), { alertId: ALERT.id, kind: "why" });

  queue.push(reply(101, "in a meeting"));
  assert.deepEqual(await handleUpdates(desk), ["why you passed on AAPL noted"]);
  assert.deepEqual(
    { action: ledger.userAction(ALERT.id)?.action, note: ledger.userAction(ALERT.id)?.note },
    { action: "pass", note: "in a meeting" },
  );
});

test("Kill switch turns the kill switch on", async () => {
  const { desk, ledger, queue, calls } = setup();
  await sendAlerts(desk, [ALERT]);
  queue.push(tap(100, "kill"));
  const log = await handleUpdates(desk);
  assert.match(log[0] ?? "", /KILL SWITCH ON/);
  // The Kill reaches the IBKR bridge too (the bridge-kill artifact): the reply says so, and how to restart it.
  const sent =
    calls
      .filter((c) => c.method === "sendMessage")
      .at(-1)
      ?.params.get("text") ?? "";
  assert.ok(sent.endsWith(`\n${BRIDGE_KILL_LINE}`), sent);
  assert.match(BRIDGE_KILL_LINE, /^IBKR bridge: it stops too, within about a minute in market hours/);
  assert.match(BRIDGE_KILL_LINE, /no new orders, unfilled entries cancelled, stops and targets stay at IBKR/);
  assert.match(
    BRIDGE_KILL_LINE,
    /send \/resume to the bridge bot \(after a third Kill in one shift it stays stopped until tomorrow\)\.$/,
  );
  assert.doesNotMatch(BRIDGE_KILL_LINE, /send \/stop/, "no extra step: the tap itself stops the bridge");
  assert.equal(ledger.getState("kill_switch"), "on");
  // A kill is not an answer to the alert itself.
  assert.equal(ledger.userAction(ALERT.id), null);
});

test("a second Kill switch tap says Already logged and changes nothing", async () => {
  const { desk, ledger, queue, calls } = setup();
  await sendAlerts(desk, [ALERT]);
  queue.push(tap(100, "kill"), tap(100, "kill"));
  const log = await handleUpdates(desk);
  assert.equal(log.length, 2);
  assert.match(log[1] ?? "", /already on/);
  assert.equal(
    calls.filter((c) => c.method === "editMessageReplyMarkup").length,
    1,
    "the buttons change once",
  );
  const kills = Number(
    ledger.db.prepare("SELECT COUNT(*) AS n FROM user_actions WHERE action = 'kill'").get()?.n,
  );
  assert.equal(kills, 1, "one kill in the journal");
  assert.match(
    calls
      .filter((c) => c.method === "answerCallbackQuery")
      .at(-1)
      ?.params.get("text") ?? "",
    /^Already logged: the kill switch is on\./,
  );
  // The tap answer says what stops: new trade ideas, not exit cues for trades already open.
  assert.match(
    calls
      .filter((c) => c.method === "answerCallbackQuery")
      .at(0)
      ?.params.get("text") ?? "",
    /No new trade ideas/,
  );
});

test("/kill typed in your chat also turns it on", async () => {
  const { desk, ledger, queue, calls } = setup();
  queue.push({
    update_id: updateId++,
    message: { message_id: 5, chat: { id: Number(ME), type: "private" }, text: "/kill" },
  });
  await handleUpdates(desk);
  assert.equal(ledger.getState("kill_switch"), "on");
  const sent =
    calls
      .filter((c) => c.method === "sendMessage")
      .at(-1)
      ?.params.get("text") ?? "";
  assert.ok(sent.endsWith(`\n${BRIDGE_KILL_LINE}`), sent);
  assert.match(QUICK_REPLIES.kill ?? "", /The IBKR bridge stops within about a minute/);
  assert.doesNotMatch(QUICK_REPLIES.kill ?? "", /send \/stop/);
  assert.ok((QUICK_REPLIES.kill ?? "").length <= 200, "a tap answer holds 200 characters");
});

const lastSent = (calls: { method: string; params: URLSearchParams }[]) =>
  calls
    .filter((c) => c.method === "sendMessage")
    .at(-1)
    ?.params.get("text") ?? "";

const typed = (text: string, chatId = Number(ME)): TgUpdate => ({
  update_id: updateId++,
  message: { message_id: 5, chat: { id: chatId, type: "private" }, text },
});

test("/resume asks first; the Yes tap clears the kill switch but never the drawdown halt", async () => {
  const { desk, ledger, queue, calls } = setup();
  ledger.setState("kill_switch", "on");
  ledger.setState("halted", "on");
  queue.push(typed("/resume"));
  assert.deepEqual(await handleUpdates(desk), ["asked to confirm /resume"]);
  assert.equal(ledger.getState("kill_switch"), "on", "nothing changes before the tap");
  const ask = calls.filter((c) => c.method === "sendMessage").at(-1);
  assert.match(ask?.params.get("text") ?? "", /Turn the kill switch off\?.*drawdown halt stays on/);
  assert.match(ask?.params.get("reply_markup") ?? "", /Yes, resume/);
  const askId = 100;
  queue.push(tap(askId, "resume"));
  assert.deepEqual(await handleUpdates(desk), ["kill switch off from your phone (/resume)"]);
  assert.equal(ledger.getState("kill_switch"), "off");
  assert.equal(ledger.getState("halted"), "on", "the drawdown halt is a risk rule: /resume leaves it");
  const said =
    calls
      .filter((c) => c.method === "sendMessage")
      .at(-1)
      ?.params.get("text") ?? "";
  assert.match(said, /Kill switch off\. The drawdown halt is still on.*Still watch-only: the desk is halted/);
  // A second tap on the same question changes nothing.
  queue.push(tap(askId, "resume"));
  assert.deepEqual(await handleUpdates(desk), ["an old /resume tap, ignored"]);
});

test("a kill after /resume voids the waiting question, and a resume tap on an alert does nothing", async () => {
  const { desk, ledger, queue, calls } = setup();
  await sendAlerts(desk, [ALERT]); // message 100
  ledger.setState("kill_switch", "on");
  queue.push(typed("/resume")); // message 101
  await handleUpdates(desk);
  queue.push(typed("/kill"), tap(101, "resume"), tap(100, "resume"));
  const log = await handleUpdates(desk);
  assert.equal(log[1], "an old /resume tap, ignored");
  assert.equal(ledger.getState("kill_switch"), "on");
  queue.push(typed("/resume", STRANGER));
  assert.deepEqual(await handleUpdates(desk), []);
  // With the switch off, /resume just says so, and names a halt that is still on.
  ledger.setState("kill_switch", "off");
  queue.push(typed("/resume"));
  assert.deepEqual(await handleUpdates(desk), ["/resume: the kill switch was already off"]);
  assert.equal(lastSent(calls), "The kill switch is already off.");
  ledger.setState("halted", "on");
  queue.push(typed("/resume"));
  await handleUpdates(desk);
  assert.match(lastSent(calls), /already off\. The desk is still halted after a drawdown/);
  // The quick reply can't know if the question expired, so it promises nothing it can't keep.
  assert.match(
    QUICK_REPLIES.resume ?? "",
    /If this is your latest \/resume question, the kill switch goes off/,
  );
  assert.ok((QUICK_REPLIES.resume ?? "").length <= 200, "a tap answer holds 200 characters");
});

test("resume on the desk clears the kill switch; only resume --halt clears the halt", () => {
  const ledger = new Ledger(":memory:");
  killSwitchOn(ledger, "cli");
  ledger.setState("halted", "on");
  assert.match(resumeDesk(ledger, "menu"), /^Kill switch off\. The drawdown halt is still on/);
  assert.equal(ledger.getState("halted"), "on");
  assert.match(resumeDesk(ledger, "cli", true), /Drawdown halt cleared\. New trade ideas start again/);
  assert.equal(ledger.getState("halted"), "off");
  assert.deepEqual(
    ledger.safetyLog().map((e) => [e.source, e.change]),
    [
      ["cli", "kill switch on"],
      ["menu", "resume: kill switch off, drawdown halt still on"],
      ["cli", "resume: kill switch already off, drawdown halt cleared"],
    ],
  );
});

test("every kill and resume from the phone is kept in the safety log, with when and where", async () => {
  const { desk, ledger, queue } = setup();
  await sendAlerts(desk, [ALERT]); // message 100
  queue.push(tap(100, "kill"));
  await handleUpdates(desk);
  queue.push(typed("/resume"));
  await handleUpdates(desk);
  queue.push(tap(Number(ledger.getState("resume_ask")), "resume"));
  await handleUpdates(desk);
  queue.push(typed("/kill"));
  await handleUpdates(desk);
  const log = ledger.safetyLog();
  assert.deepEqual(
    log.map((e) => [e.source, e.change]),
    [
      ["phone", "kill switch on"],
      ["phone", "resume: kill switch off"],
      ["phone", "kill switch on"],
    ],
  );
  assert.ok(
    log.every((e) => !Number.isNaN(Date.parse(e.at))),
    "each entry has its time",
  );
});

test("taps and replies from any other chat change nothing", async () => {
  const { desk, ledger, queue } = setup();
  await sendAlerts(desk, [ALERT]);
  queue.push(tap(100, "kill", STRANGER), tap(100, "take", STRANGER));
  queue.push({
    update_id: updateId++,
    message: { message_id: 5, chat: { id: STRANGER, type: "private" }, text: "/kill" },
  });
  await handleUpdates(desk);
  assert.equal(ledger.getState("kill_switch"), null);
  assert.equal(ledger.userAction(ALERT.id), null);
});

test("taps on the test alert are answered but change nothing", async () => {
  const { desk, ledger, queue } = setup();
  await sendAlert(desk, TEST_ALERT_ID, "TEST");
  queue.push(tap(100, "kill"), tap(100, "take"), tap(100, "pass"));
  assert.deepEqual(await handleUpdates(desk), [
    "test tap: Kill switch",
    "test tap: Paper trade it",
    "test tap: Pass",
  ]);
  assert.equal(ledger.getState("kill_switch"), null);
  assert.equal(ledger.userAction(TEST_ALERT_ID), null);
});

test("each update is handled once, even across runs", async () => {
  const { desk, ledger, queue } = setup();
  await sendAlerts(desk, [ALERT]);
  queue.push(tap(100, "take"));
  await handleUpdates(desk);
  assert.deepEqual(await handleUpdates(desk), []);
  assert.equal(Number(ledger.db.prepare("SELECT COUNT(*) AS n FROM user_actions").get()?.n), 1);
});

test("after Paper trade it, a reply with your fill is saved privately and can add the exit later", async () => {
  const { desk, ledger, calls, queue } = setup();
  ledger.addAlert(ALERT);
  await sendAlerts(desk, [ALERT]);
  queue.push(tap(100, "take"));
  await handleUpdates(desk);
  const ask = calls.filter((c) => c.method === "sendMessage").at(-1);
  assert.match(ask?.params.get("text") ?? "", /reply to this message with your fill price/);
  assert.deepEqual(ledger.alertMessage(ME, 101), { alertId: ALERT.id, kind: "fill" });

  queue.push(reply(101, "not a price"));
  assert.deepEqual(await handleUpdates(desk), []);
  assert.equal(ledger.myFills().length, 0);

  queue.push(reply(101, "$101.25"));
  assert.deepEqual(await handleUpdates(desk), ["your fill on AAPL noted"]);
  queue.push(reply(101, "101.25 -> 104.10"));
  await handleUpdates(desk);
  assert.deepEqual(
    ledger.myFills().map((f) => [f.alertId, f.entry, f.exit]),
    [[ALERT.id, 101.25, 104.1]],
  );
});

test("fill replies are read in the usual shapes", () => {
  assert.deepEqual(parseFill("101.25"), { entry: 101.25, exit: null });
  assert.deepEqual(parseFill("$101.25, $104"), { entry: 101.25, exit: 104 });
  assert.deepEqual(parseFill("101.25 to 104.10"), { entry: 101.25, exit: 104.1 });
  assert.equal(parseFill("bought some"), null);
  assert.equal(parseFill("0"), null);
});

test("/scorecard sends the private real vs paper scorecard and logs nothing about it", async () => {
  const { desk, calls, queue } = setup();
  queue.push({
    update_id: updateId++,
    message: { message_id: 6, chat: { id: Number(ME), type: "private" }, text: "/scorecard" },
  });
  assert.deepEqual(await handleUpdates(desk), ["sent your real vs paper scorecard"]);
  const sent = calls.filter((c) => c.method === "sendMessage").at(-1);
  assert.match(sent?.params.get("text") ?? "", /^REAL vs PAPER \(private/);
});

test("a second tap of the same button says Already logged and logs nothing twice", async () => {
  const { desk, ledger, calls, queue } = setup();
  ledger.addAlert(ALERT);
  await sendAlerts(desk, [ALERT]);
  queue.push(tap(100, "take"), tap(100, "take"));
  assert.deepEqual(await handleUpdates(desk), ["you paper traded AAPL", "AAPL already logged"]);
  const count = () => Number(ledger.db.prepare("SELECT COUNT(*) AS n FROM user_actions").get()?.n);
  assert.equal(count(), 1);
  assert.equal(calls.filter((c) => c.method === "sendMessage").length, 2, "one alert, one fill question");
  assert.match(
    calls
      .filter((c) => c.method === "answerCallbackQuery")
      .at(-1)
      ?.params.get("text") ?? "",
    /^Already logged: you paper traded AAPL\./,
  );
  queue.push(tap(100, "pass"), tap(100, "pass"));
  assert.deepEqual(await handleUpdates(desk), ["you passed on AAPL", "AAPL already logged"]);
  assert.equal(ledger.userAction(ALERT.id)?.action, "pass", "changing your mind still counts");
  assert.equal(count(), 2);
});
