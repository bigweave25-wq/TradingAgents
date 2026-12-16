import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { Ledger } from "../src/core/db.ts";
import { type AlertInit, checkAlertRequest } from "../src/core/guard.ts";
import { sendMorningList } from "../src/flow/digest.ts";
import { type ButtonDesk, handleUpdates, readTaps, sendAlert, tapFailures } from "../src/notify/buttons.ts";
import { answerTapsQuickly, QUICK_MAX_FAILURES } from "../src/notify/quickTaps.ts";
import { phoneSetupMissing, SendLog } from "../src/notify/sendLog.ts";
import { PartialSendError, Telegram, TelegramError, type TgUpdate } from "../src/notify/telegram.ts";

test("the send log counts failed sends and logs one line per kind of message", async () => {
  const lines: string[] = [];
  const log = new SendLog((l) => lines.push(l));
  assert.equal(await log.send("evening results", async () => true), true);
  assert.equal(
    await log.send("weekly league report", async () => false),
    false,
    "a batch with a failed part fails",
  );
  assert.equal(
    await log.send("chief warnings", async () => {
      throw new Error("Telegram sendMessage failed: Bad Gateway.");
    }),
    false,
  );
  log.note("alerts", 2, 1);
  await assert.rejects(
    log.must("opening check", async () => {
      throw new Error("down");
    }),
  );
  assert.equal(log.failed, 4);
  assert.equal(log.sent, 3);
  assert.deepEqual(lines.slice(0, 3), [
    "Phone: evening results: sent ok.",
    "Phone: weekly league report: failed (part of it did not go).",
    "Phone: chief warnings: failed (Telegram sendMessage failed: Bad Gateway.).",
  ]);
  assert.match(log.summary() ?? "", /^Phone: 4 sends failed this run/);
  assert.equal(new SendLog(() => undefined).summary(), null);
});

test("on GitHub Actions, scan, intraday and review stop when the Telegram secrets are missing", () => {
  const ci = { GITHUB_ACTIONS: "true", CI: "true" };
  for (const command of ["scan", "intraday", "review"]) {
    assert.match(phoneSetupMissing(command, ci) ?? "", /TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID/);
    assert.match(
      phoneSetupMissing(command, { ...ci, TELEGRAM_BOT_TOKEN: "1:x" }) ?? "",
      /the TELEGRAM_CHAT_ID secret is missing/,
    );
    assert.equal(
      phoneSetupMissing(command, { ...ci, TELEGRAM_BOT_TOKEN: "1:x", TELEGRAM_CHAT_ID: "42" }),
      null,
    );
  }
  assert.equal(phoneSetupMissing("scan", {}), null, "on your own machine the desk runs without them");
  assert.equal(phoneSetupMissing("status", ci), null);
});

test("the morning list is marked done only after it went", async () => {
  const ledger = new Ledger(":memory:");
  const now = new Date("2024-07-01T12:38:00Z");
  assert.equal(
    await sendMorningList(ledger, "digest:2024-07-01", now, async () => {
      throw new Error("could not reach Telegram (TypeError)");
    }),
    false,
  );
  assert.equal(ledger.getState("digest:2024-07-01"), null, "the next run sends it again");
  assert.equal(await sendMorningList(ledger, "digest:2024-07-01", now, async () => 1), true);
  assert.equal(ledger.getState("digest:2024-07-01"), now.toISOString());
  ledger.close();
});

test("a long morning list whose second part fails is marked done, so its first part never comes twice", async () => {
  // A fake Telegram: the first message goes, every later one fails for good.
  let sends = 0;
  const bot = new Telegram(
    "1:x",
    async (url: string, init?: AlertInit) => {
      checkAlertRequest(url, init?.method);
      sends++;
      if (sends === 1) return new Response(JSON.stringify({ ok: true, result: { message_id: 7 } }));
      return new Response(JSON.stringify({ ok: false, description: "Bad Request: chat not found" }), {
        status: 400,
      });
    },
    async () => undefined,
  );
  const list = `MORNING LIST\n\n${"idea line\n".repeat(300)}\n\n${"market line\n".repeat(300)}`;
  assert.ok(list.length > 4096);
  const err = await bot.send("42", list).then(
    () => null,
    (e: unknown) => e,
  );
  assert.ok(err instanceof PartialSendError, String(err));
  assert.equal(err.sent, 1);
  assert.equal(err.total, 2);
  assert.match(err.message, /part 2 of 2/);
  // The send log counts the failure (the run ends red) and passes the real error on.
  const lines: string[] = [];
  const phone = new SendLog((l) => lines.push(l));
  const ledger = new Ledger(":memory:");
  const now = new Date("2024-07-01T12:38:00Z");
  sends = 0;
  assert.equal(
    await sendMorningList(ledger, "digest:2024-07-01", now, () =>
      phone.must("morning list", () => bot.send("42", list)),
    ),
    true,
    "part 1 is on the phone: the list counts as sent",
  );
  assert.equal(ledger.getState("digest:2024-07-01"), now.toISOString());
  assert.equal(phone.failed, 1);
  assert.match(lines.join("\n"), /Phone: morning list: failed \(.*part 2 of 2/);
  ledger.close();
});

/** A quick-tap bot whose every look fails with `status`, or a dropped connection when null. */
function failingBot(status: number | null) {
  let looks = 0;
  const bot = new Telegram(
    "1:x",
    async (url: string) => {
      checkAlertRequest(url);
      looks++;
      if (status === null) throw new TypeError("fetch failed");
      return new Response(JSON.stringify({ ok: false, description: `error ${status}` }), { status });
    },
    async () => undefined,
  );
  return { bot, looks: () => looks };
}

test("quick taps give up at once on a bad token, and exit with an error", async () => {
  for (const status of [401, 403]) {
    const { bot, looks } = failingBot(status);
    let t = 0;
    await assert.rejects(
      answerTapsQuickly({
        bot,
        chatId: "42",
        until: new Date(1e7),
        now: () => new Date(t),
        sleep: async (ms) => {
          t += ms;
        },
      }),
      (e: Error) => e instanceof TelegramError && /stopped/i.test(e.message),
    );
    assert.equal(looks(), 1, `${status}: no second look`);
  }
});

test("quick taps give up after a few failed looks in a row", async () => {
  const { bot } = failingBot(null);
  let t = 0;
  let naps = 0;
  await assert.rejects(
    answerTapsQuickly({
      bot,
      chatId: "42",
      until: new Date(1e9),
      now: () => new Date(t),
      sleep: async (ms) => {
        naps++;
        t += ms;
      },
    }),
    new RegExp(`${QUICK_MAX_FAILURES} failed looks in a row`),
  );
  assert.equal(naps, QUICK_MAX_FAILURES - 1, "waited between looks, then stopped");
});

test("a tap that fails is counted, with its reason, and the rest still count", async () => {
  const ledger = new Ledger(":memory:");
  const queue: TgUpdate[] = [];
  let id = 100;
  const bot = new Telegram("1:x", async (url: string, init?: AlertInit) => {
    const method = checkAlertRequest(url, init?.method).pathname.split("/").at(-1);
    if (method === "editMessageReplyMarkup")
      return new Response(
        JSON.stringify({ ok: false, description: "Bad Request: message to edit not found" }),
        {
          status: 400,
        },
      );
    const result = method === "getUpdates" ? queue.splice(0) : { message_id: id++ };
    return new Response(JSON.stringify({ ok: true, result }));
  });
  const desk: ButtonDesk = { ledger, bot, chatId: "42" };
  await sendAlert(desk, "alert:2026-12-14:AAPL:rico@1", "BUY AAPL");
  queue.push(
    {
      update_id: 1,
      callback_query: {
        id: "t1",
        from: { id: 42 },
        data: "take",
        message: { message_id: 100, chat: { id: 42, type: "private" } },
      },
    },
    { update_id: 2, message: { message_id: 7, chat: { id: 42, type: "private" }, text: "/help" } },
  );
  const lines = await handleUpdates(desk);
  const failed = tapFailures(lines);
  assert.equal(failed.length, 1);
  assert.match(failed[0] ?? "", /^tap failed: .*message to edit not found/);
  assert.equal(lines.length - failed.length, 1, "the /help reply still counted");
  ledger.close();
});

test("a swing alert that fails to send is counted, so the evening review ends red", () => {
  const cli = readFileSync(new URL("../src/cli.ts", import.meta.url), "utf8");
  const swings = cli.slice(cli.indexOf("async function afterCloseSwings"));
  const body = swings.slice(0, swings.indexOf("\n}\n"));
  assert.match(body, /phone\.send\("swing alert", \(\) =>\s*sendAlert\(/);
  assert.doesNotMatch(body, /await sendAlert\(/, "no send outside the phone log");
});

test("a run that can't read your taps is watch-only and ends red", async () => {
  const ledger = new Ledger(":memory:");
  const bot = new Telegram("1:x", async (url: string, init?: AlertInit) => {
    checkAlertRequest(url, init?.method);
    return new Response(JSON.stringify({ ok: false, description: "Unauthorized" }), { status: 401 });
  });
  const { lines, unread } = await readTaps({ ledger, bot, chatId: "42" });
  assert.deepEqual(lines, []);
  assert.match(unread ?? "", /Unauthorized|401/);
  // The run's wiring: every path that sends a new idea checks it first, and the run fails.
  const cli = readFileSync(new URL("../src/cli.ts", import.meta.url), "utf8");
  const body = (name: string) => {
    const from = cli.slice(cli.indexOf(`async function ${name}(`));
    return from.slice(0, from.indexOf("\n}\n"));
  };
  assert.match(body("logTaps"), /tapsUnread = unread;[\s\S]*process\.exitCode = 1/);
  for (const name of ["deliver", "stockChecks", "runOpeningCheck", "afterCloseSwings"])
    assert.match(body(name), /if \(tapsUnread\)/, name);
  ledger.close();
});

test("a menu resume and the crypto and futures scans read your taps before anything else", () => {
  const cli = readFileSync(new URL("../src/cli.ts", import.meta.url), "utf8");
  const body = (name: string) => {
    const from = cli.slice(cli.indexOf(`async function ${name}(`));
    return from.slice(0, from.indexOf("\n}\n"));
  };
  // resume: a Kill tapped just before is logged first, so the next run can't turn the switch back on.
  const resume = cli.slice(cli.indexOf('case "resume":'));
  const resumeCase = resume.slice(0, resume.indexOf("return 0;"));
  assert.match(resumeCase, /await logTaps\(buttonDesk\(ledger\)\);\s*if \(tapsUnread\) \{[^}]*return 1;/);
  assert.ok(resumeCase.indexOf("logTaps") < resumeCase.indexOf("resumeDesk("), "taps before the resume");
  // crypto and futures: a Kill tapped in the evening stops the night's ideas; unread taps send none.
  for (const name of ["crypto", "futures"]) {
    const b = body(name);
    assert.match(b, /await logTaps\(buttonDesk\(ledger\)\);/, name);
    assert.ok(b.indexOf("logTaps") < b.indexOf("Scan({"), `${name}: taps before the scan`);
    assert.match(b, /stopped: tapsStop\(\)/, name);
  }
});
