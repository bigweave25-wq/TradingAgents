import assert from "node:assert/strict";
import { test } from "node:test";
import { Ledger } from "../src/core/db.ts";
import { type AlertInit, checkAlertRequest } from "../src/core/guard.ts";
import { type ButtonDesk, handleUpdates, sendAlert } from "../src/notify/buttons.ts";
import { answerTapsQuickly, QUICK_REPLIES } from "../src/notify/quickTaps.ts";
import { Telegram, type TgUpdate } from "../src/notify/telegram.ts";
import { botParams } from "./helpers.ts";

const ME = "42";

/**
 * A fake Telegram with Telegram's read rule: getUpdates with an offset marks everything before it read;
 * without one it marks nothing. `answerFails` makes answerCallbackQuery fail like an old tap does.
 */
function fakeTelegram(opts: { answerFails?: boolean; conflicts?: number } = {}) {
  const calls: { method: string; params: URLSearchParams }[] = [];
  let queue: TgUpdate[] = [];
  let conflicts = opts.conflicts ?? 0;
  let nextMessage = 100;
  const fetcher = async (url: string, init?: AlertInit): Promise<Response> => {
    const parsed = checkAlertRequest(url, init?.method);
    const method = parsed.pathname.split("/").at(-1) as string;
    calls.push({ method, params: botParams(url, init) });
    const fail = (description: string, status: number) =>
      new Response(JSON.stringify({ ok: false, description }), { status });
    let result: unknown = true;
    if (method === "sendMessage") result = { message_id: nextMessage++ };
    if (method === "getUpdates") {
      if (conflicts > 0) {
        conflicts--;
        return fail("Conflict: terminated by other getUpdates request", 409);
      }
      const offset = parsed.searchParams.get("offset");
      if (offset !== null) queue = queue.filter((u) => u.update_id >= Number(offset));
      result = queue;
    }
    if (method === "answerCallbackQuery" && opts.answerFails)
      return fail("Bad Request: query is too old and response timeout expired or query ID is invalid", 400);
    return new Response(JSON.stringify({ ok: true, result }));
  };
  const naps: number[] = [];
  const bot = new Telegram("1:x", fetcher, async (ms) => {
    naps.push(ms);
  });
  return { bot, calls, naps, push: (u: TgUpdate) => queue.push(u), queued: () => queue.length };
}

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

/** A clock that moves a few seconds per look, so the loop ends after `looks` looks. */
function clock(looks: number) {
  let t = 0;
  const start = Date.parse("2026-12-15T15:00:00Z");
  return {
    now: () => new Date(start + t * 1000),
    sleep: async (ms: number) => {
      t += ms / 1000;
    },
    until: new Date(start + looks * 2000),
  };
}

test("quick taps: each tap from your chat is answered once, and left in the queue for the desk", async () => {
  const tg = fakeTelegram();
  tg.push(tap(100, "take"));
  tg.push(tap(101, "pass"));
  tg.push(tap(102, "kill", 999)); // a stranger: left for the desk to turn away
  const c = clock(3);
  const answered = await answerTapsQuickly({ bot: tg.bot, chatId: ME, ...c });
  assert.equal(answered, 2);
  const answers = tg.calls.filter((x) => x.method === "answerCallbackQuery");
  assert.deepEqual(
    answers.map((a) => a.params.get("text")),
    [QUICK_REPLIES.take, QUICK_REPLIES.pass],
  );
  // It never marks anything read, so every tap is still waiting for the desk.
  assert.ok(tg.calls.filter((x) => x.method === "getUpdates").every((x) => !x.params.has("offset")));
  assert.equal(tg.queued(), 3);
  // It asks for the same update types as the desk: Telegram keeps the last list it was given.
  const types = tg.calls.find((x) => x.method === "getUpdates")?.params.get("allowed_updates");
  assert.equal(types, JSON.stringify(["message", "callback_query"]));
});

test("quick taps: the first Kill tap from your chat is answered, handed on once, and the loop ends", async () => {
  const tg = fakeTelegram();
  tg.push(tap(102, "kill", 999)); // a stranger's Kill: never handed on
  tg.push(tap(100, "take"));
  tg.push(tap(101, "kill"));
  tg.push(tap(103, "pass"));
  const c = clock(50);
  let kills = 0;
  const answered = await answerTapsQuickly({ bot: tg.bot, chatId: ME, ...c, stopAtKill: () => kills++ });
  assert.equal(kills, 1);
  assert.equal(answered, 2, "Paper trade it and the Kill are answered; it stops before the Pass");
  const answers = tg.calls.filter((x) => x.method === "answerCallbackQuery");
  assert.deepEqual(
    answers.map((a) => a.params.get("text")),
    [QUICK_REPLIES.take, QUICK_REPLIES.kill],
  );
  assert.equal(
    tg.calls.filter((x) => x.method === "getUpdates").length,
    1,
    "stopped at once, on the first look",
  );
  assert.equal(tg.queued(), 4, "still left for the desk, which turns its own kill switch on");
});

test("quick taps: a typed /kill from your chat is handed on too; a stranger's is not", async () => {
  const msg = (text: string, chatId = Number(ME)): TgUpdate => ({
    update_id: updateId++,
    message: { message_id: updateId, chat: { id: chatId, type: "private" }, text },
  });
  const stranger = fakeTelegram();
  stranger.push(msg("/kill", 999));
  stranger.push(msg("/killall"));
  let kills = 0;
  await answerTapsQuickly({ bot: stranger.bot, chatId: ME, ...clock(3), stopAtKill: () => kills++ });
  assert.equal(kills, 0);
  const mine = fakeTelegram();
  mine.push(msg("/kill@desk_bot"));
  await answerTapsQuickly({ bot: mine.bot, chatId: ME, ...clock(50), stopAtKill: () => kills++ });
  assert.equal(kills, 1);
  assert.equal(mine.calls.filter((x) => x.method === "getUpdates").length, 1);
});

test("quick taps: a Kill handed on already is only answered; the next new one is handed on", async () => {
  const tg = fakeTelegram();
  const first = tap(100, "kill");
  tg.push(first);
  const handed = new Set<string>([first.callback_query?.id ?? ""]);
  const keys: string[] = [];
  await answerTapsQuickly({ bot: tg.bot, chatId: ME, ...clock(3), handed, stopAtKill: (k) => keys.push(k) });
  assert.equal(keys.length, 0, "still in the queue, but handed on before");
  const second = tap(101, "kill");
  tg.push(second);
  await answerTapsQuickly({ bot: tg.bot, chatId: ME, ...clock(50), handed, stopAtKill: (k) => keys.push(k) });
  assert.deepEqual(keys, [second.callback_query?.id]);
});

test("quick taps: without stopAtKill a Kill tap is only answered, and the loop runs on", async () => {
  const tg = fakeTelegram();
  tg.push(tap(100, "kill"));
  const answered = await answerTapsQuickly({ bot: tg.bot, chatId: ME, ...clock(3) });
  assert.equal(answered, 1);
  assert.ok(tg.calls.filter((x) => x.method === "getUpdates").length > 1);
});

test("quick taps: the replies promise nothing the desk doesn't do and never mention an order placed", () => {
  for (const text of Object.values(QUICK_REPLIES)) {
    assert.ok(text.length <= 200, "Telegram shows at most 200 characters");
    assert.doesNotMatch(text, /order(ed)? (placed|sent)|bought|sold/i);
  }
});

test("quick taps: a failed look waits and carries on; an answer that fails is skipped", async () => {
  const tg = fakeTelegram({ conflicts: 4, answerFails: true });
  tg.push(tap(100, "take"));
  const c = clock(20);
  const answered = await answerTapsQuickly({ bot: tg.bot, chatId: ME, ...c });
  assert.equal(answered, 0);
  assert.equal(tg.calls.filter((x) => x.method === "answerCallbackQuery").length, 1, "tried once, not again");
});

test("desk run: a conflict with the quick-tap job is retried, and a tap it already answered is still logged", async () => {
  const tg = fakeTelegram({ conflicts: 1, answerFails: true });
  const ledger = new Ledger(":memory:");
  const desk: ButtonDesk = { ledger, bot: tg.bot, chatId: ME };
  await sendAlert(desk, "alert:2026-12-14:AAPL:rico@1", "BUY AAPL");
  tg.push(tap(100, "pass"));
  const lines = await handleUpdates(desk);
  assert.deepEqual(lines, ["you passed on AAPL"]);
  assert.deepEqual(tg.naps, [1000], "waited a second after the conflict");
  // The why question still went out, even though the answer to the tap failed.
  assert.ok(
    tg.calls.some(
      (x) => x.method === "sendMessage" && /Reply to this message/.test(x.params.get("text") ?? ""),
    ),
  );
  assert.equal(tg.queued(), 1);
  await handleUpdates(desk);
  assert.equal(tg.queued(), 0, "marked read on the next look");
});

test("desk run: anything but a conflict is not retried", async () => {
  const tg = fakeTelegram();
  const broken = new Telegram(
    "1:x",
    async () => new Response(JSON.stringify({ ok: false, description: "Unauthorized" }), { status: 401 }),
    async () => {
      throw new Error("should not sleep");
    },
  );
  await assert.rejects(broken.updates(0, 0), /Unauthorized/);
  assert.equal(tg.naps.length, 0);
});
