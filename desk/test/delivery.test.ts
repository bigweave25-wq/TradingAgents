import assert from "node:assert/strict";
import { test } from "node:test";
import { type AlertInit, checkAlertRequest } from "../src/core/guard.ts";
import { chunk, splitLong } from "../src/notify/outbox.ts";
import { isFatal, stripHtml, TEXT_MAX, Telegram, TelegramError } from "../src/notify/telegram.ts";
import { botParams } from "./helpers.ts";

/**
 * A fake Telegram that answers from a script: each entry is the HTTP status and body for one call, or
 * "network" to throw like a dropped connection. Every call and every wait is recorded.
 */
function scripted(script: (number | "network" | [number, Record<string, unknown>])[]) {
  const calls: { method: string; verb: string; params: URLSearchParams; urlLength: number }[] = [];
  const naps: number[] = [];
  let id = 1;
  const fetcher = async (url: string, init?: AlertInit): Promise<Response> => {
    const parsed = checkAlertRequest(url, init?.method);
    calls.push({
      method: parsed.pathname.split("/").at(-1) ?? "",
      verb: init?.method ?? "GET",
      params: botParams(url, init),
      urlLength: url.length,
    });
    const next = script.shift() ?? 200;
    if (next === "network") throw new TypeError("fetch failed");
    const [status, extra] = Array.isArray(next) ? next : [next, {}];
    const body =
      status === 200
        ? { ok: true, result: { message_id: id++ } }
        : { ok: false, error_code: status, description: `error ${status}`, ...extra };
    return new Response(JSON.stringify(body), { status });
  };
  const bot = new Telegram("1:x", fetcher, async (ms) => {
    naps.push(ms);
  });
  return { bot, calls, naps };
}

test("telegram retries a dropped connection and 5xx errors after 1, 2 and 4 seconds", async () => {
  const t = scripted(["network", 502, 500, 200]);
  assert.equal(await t.bot.send("42", "hello"), 1);
  assert.equal(t.calls.length, 4);
  assert.deepEqual(t.naps, [1000, 2000, 4000]);
});

test("telegram waits out a 429 for as long as Telegram asks", async () => {
  const t = scripted([[429, { parameters: { retry_after: 7 } }], 200]);
  await t.bot.send("42", "hello");
  assert.deepEqual(t.naps, [7000]);
});

test("telegram gives up after three retries, and never retries 400, 401 or 403", async () => {
  const down = scripted([503, 503, 503, 503, 200]);
  await assert.rejects(
    down.bot.send("42", "x"),
    (e: Error) => e instanceof TelegramError && e.status === 503,
  );
  assert.equal(down.calls.length, 4);
  for (const status of [400, 401, 403]) {
    const t = scripted([status, 200]);
    await assert.rejects(
      t.bot.send("42", "x"),
      (e: Error) => e instanceof TelegramError && e.status === status,
    );
    assert.equal(t.calls.length, 1, `${status} is not retried`);
    assert.deepEqual(t.naps, []);
  }
  assert.ok(isFatal(new TelegramError("x", 401)));
  assert.ok(!isFatal(new TelegramError("x", 429)));
  // A wait longer than a minute is not waited out: the run reports the failure instead.
  const slow = scripted([[429, { parameters: { retry_after: 600 } }], 200]);
  await assert.rejects(slow.bot.send("42", "x"), /error 429/);
});

test("a text message is POSTed with a form body, so a long one never makes a long URL", async () => {
  const t = scripted([]);
  await t.bot.send("42", "BUY AAPL & hold", { html: true });
  const [call] = t.calls;
  assert.equal(call?.verb, "POST");
  assert.equal(call?.params.get("text"), "BUY AAPL & hold");
  assert.equal(call?.params.get("parse_mode"), "HTML");
  assert.ok((call?.urlLength ?? 999) < 60, "the text is not in the URL");
});

test("a 6,000-character memo arrives whole, in two parts split at a blank line", async () => {
  const sections = Array.from({ length: 12 }, (_, i) => `Section ${i + 1}\n${"word ".repeat(98)}end.`);
  const memo = `${sections.join("\n\n")}\n\nTHREE THINGS THAT NEED YOU: 1. 2. 3.`;
  assert.ok(memo.length > 6000 && memo.length < 8000);
  const t = scripted([]);
  const id = await t.bot.send("42", memo, { buttons: [["OK", "ok"]] });
  assert.equal(t.calls.length, 2);
  const texts = t.calls.map((c) => c.params.get("text") ?? "");
  for (const x of texts) assert.ok(x.length <= TEXT_MAX);
  assert.equal(texts.join("\n\n"), memo, "nothing lost, nothing cut mid-paragraph");
  assert.ok(texts[1]?.endsWith("1. 2. 3."));
  // The buttons ride on the last part, and its ID comes back.
  assert.equal(t.calls[0]?.params.get("reply_markup"), null);
  assert.ok(t.calls[1]?.params.get("reply_markup"));
  assert.equal(id, 2);
});

test("long HTML is never cut inside a tag or entity", () => {
  const line = "🟢 <b>NVDA</b> hit its target · +1.23R on paper &amp; AT&amp;T held.";
  const text = Array.from({ length: 120 }, () => line).join(" ");
  for (const part of splitLong(text, 1000, true)) {
    assert.ok(part.length <= 1000);
    assert.equal((part.match(/<b>/g) ?? []).length, (part.match(/<\/b>/g) ?? []).length, part.slice(-40));
    assert.doesNotMatch(part, /<[^>]*$/, "no open tag at the end");
    assert.doesNotMatch(part, /&[a-z#0-9]*$/i, "no cut entity at the end");
  }
  // With no space at all, the hard cut still steps back out of a tag.
  const dense = `${"x".repeat(998)}<b>bold</b>${"y".repeat(50)}`;
  assert.equal(splitLong(dense, 1000, true)[0], "x".repeat(998));
  const entity = `${"x".repeat(997)}&amp;${"y".repeat(50)}`;
  assert.equal(splitLong(entity, 1000, true)[0], "x".repeat(997));
  // chunk() keeps short parts whole and packs them.
  assert.deepEqual(chunk(["a", "b"], 10), ["a\n\nb"]);
});

test("plain text with '<' or '&' still splits at a blank line, never mid-word", async () => {
  // A plain memo (no HTML): its '<' is a less-than sign, not a tag.
  const paras = Array.from({ length: 40 }, (_, i) => `Paragraph ${i}: ${"word ".repeat(28)}end.`);
  const memo = `Chief weekly memo: win rate < 40% this week.\n\n${paras.join("\n\n")}\n\nTHREE THINGS.`;
  assert.ok(memo.length > TEXT_MAX && memo.length < 2 * TEXT_MAX);
  const t = scripted([]);
  await t.bot.send("42", memo);
  const texts = t.calls.map((c) => c.params.get("text") ?? "");
  assert.equal(texts.length, 2, "two parts, not three");
  assert.equal(texts.join("\n\n"), memo, "cut at a blank line");
  assert.ok(texts[0]?.startsWith("Chief weekly memo: win rate < 40% this week."));
  // '&' in plain text is just a character.
  const att = `${"x".repeat(4090)} AT&T rest of text ${"y".repeat(100)}`;
  assert.equal(splitLong(att, TEXT_MAX)[0], `${"x".repeat(4090)} AT&T`);
  assert.equal(chunk([att], TEXT_MAX)[0], `${"x".repeat(4090)} AT&T`);
});

test("a part Telegram can't read as HTML goes again as plain text", async () => {
  const t = scripted([[400, { description: "Bad Request: can't parse entities: unclosed tag" }], 200]);
  await t.bot.send("42", "<b>NVDA &amp; AMD</b> <i>open", { html: true });
  assert.equal(t.calls.length, 2);
  assert.equal(t.calls[1]?.params.get("parse_mode"), null);
  assert.equal(t.calls[1]?.params.get("text"), "NVDA & AMD open");
  assert.equal(stripHtml("a &lt;b&gt; &amp; <a href='x'>c</a>"), "a <b> & c");
  // Any other 400 is a real failure, not a parsing one: no second try.
  const other = scripted([[400, { description: "Bad Request: chat not found" }], 200]);
  await assert.rejects(other.bot.send("42", "<b>x</b>", { html: true }), /chat not found/);
  assert.equal(other.calls.length, 1);
});
