// The phone alert's buttons (blueprint.md step 2): Paper trade it, Pass and Kill switch. A tap is
// logged against its alert in the ledger; after a pass the bot asks why, and your reply becomes the
// note kept with the alert. The kill switch stops all alerts until /resume (confirmed with a tap) or
// "resume" on the desk. Only taps and replies
// from TELEGRAM_CHAT_ID count. Nothing here can trade: "Paper trade it" only records your choice.

import type { Ledger } from "../core/db.ts";
import type { Alert } from "../core/types.ts";
import { queueRule, RULES, rulesText } from "../flow/rules.ts";
import { killSwitchOn, RESUME_ASK, resumeDesk } from "../flow/state.ts";
import { lastScores, parseTicker, queueAsk, unwatch, WATCH, watch, watchList } from "../flow/watchList.ts";
import { realVsPaper, scorecardText } from "../report/scorecard.ts";
import { alertButtons } from "./fancy.ts";
import {
  type Button,
  type Buttons,
  CAPTION_MAX,
  type Telegram,
  type TgMessage,
  type TgUpdate,
} from "./telegram.ts";

/** The alert ID the test alert's buttons point at. Taps on it are answered but change nothing. */
export const TEST_ALERT_ID = "test";

const ALERT_BUTTONS: Button[] = [
  ["Paper trade it", "take"],
  ["Pass", "pass"],
  ["Kill switch", "kill"],
];
const KILL: [string, string] = ["Kill switch", "kill"];
/**
 * What a kill means for the IBKR bridge (a separate program with its own Telegram bot). In market hours the
 * tap-answer job hands the Kill on as the `bridge-kill` artifact, which the bridge checks before every pass
 * (desk/broker/ibkr_bridge/phone_kill.py); otherwise the desk's kill switch reaches it in the next morning's
 * ledger. Only the bridge bot's /resume restarts it, and not after a third Kill in one shift (the tap job
 * hands on no fourth, so the third holds for the day). Every kill reply says so.
 */
export const BRIDGE_KILL_LINE =
  "IBKR bridge: it stops too, within about a minute in market hours (else before it next trades): no new orders, unfilled entries cancelled, stops and targets stay at IBKR. To restart it, send /resume to the bridge bot (after a third Kill in one shift it stays stopped until tomorrow).";
const KILLED: [string, string] = ["Kill switch is ON", "done"];
/**
 * What the kill switch stops, in plain words: new trade ideas, watch pings and the opening check. Exit
 * cues for paper trades already open and the evening results still come, so an open trade is never left
 * without its exit.
 */
const KILL_TEXT =
  "KILL SWITCH ON. No new trade ideas until you send /resume and confirm it. Exit cues for paper trades already open, and the evening results, still come";

/** The confirm button under the /resume question. */
const RESUME_YES: Button = ["Yes, resume", "resume"];

const OFFSET_KEY = "telegram_offset";

export interface ButtonDesk {
  ledger: Ledger;
  bot: Telegram;
  /** Your chat: the only one whose taps and replies count. */
  chatId: string;
}

const symbolOf = (alertId: string) => alertId.split(":")[2] ?? alertId;

/** The alert's Open card and Details row, kept when its tap buttons change. */
function linkRowOf(message: TgMessage): Button[] {
  const row = message.reply_markup?.inline_keyboard?.[1] ?? [];
  return row.map((b) => (b.url ? { text: b.text, url: b.url } : ([b.text, b.callback_data ?? ""] as Button)));
}

/** New tap buttons for an alert, with its Open card and Details row still under them. */
const withLinks = (message: TgMessage, taps: Button[]): Buttons => {
  const links = linkRowOf(message);
  return links.length ? [taps, links] : taps;
};

/** The dressed-up form of an alert: a Telegram HTML caption and the app link for its Open card button. */
export interface Fancy {
  html: string;
  link: string | null;
}

/** Where an alert's full text is kept for its Details button. */
const detailKey = (alertId: string) => `details:${alertId}`;

/**
 * Sends one alert with its buttons and remembers which message carries it. With a chart card it goes
 * as a photo with the alert as the caption; an alert longer than a caption allows has its last lines
 * sent right after as a reply, so nothing is cut. With `fancy`, the caption is the short HTML one and
 * the full text waits behind a Details button, with Open card beside it.
 */
export async function sendAlert(
  desk: ButtonDesk,
  alertId: string,
  text: string,
  card?: Uint8Array | null,
  fancy?: Fancy | null,
): Promise<void> {
  if (fancy && fancy.html.length <= CAPTION_MAX) {
    desk.ledger.setState(detailKey(alertId), text);
    const buttons = alertButtons(ALERT_BUTTONS, fancy.link);
    const messageId = card
      ? await desk.bot.sendPhoto(desk.chatId, card, fancy.html, buttons, true)
      : await desk.bot.send(desk.chatId, fancy.html, { buttons, html: true });
    desk.ledger.addAlertMessage(desk.chatId, messageId, alertId, "alert");
    return;
  }
  if (!card) {
    const messageId = await desk.bot.send(desk.chatId, text, { buttons: ALERT_BUTTONS });
    desk.ledger.addAlertMessage(desk.chatId, messageId, alertId, "alert");
    return;
  }
  const { caption, rest } = splitCaption(text);
  const messageId = await desk.bot.sendPhoto(desk.chatId, card, caption, ALERT_BUTTONS);
  desk.ledger.addAlertMessage(desk.chatId, messageId, alertId, "alert");
  if (rest) await desk.bot.send(desk.chatId, rest);
}

/** Splits alert text at a line break so the first part fits a photo caption. */
export function splitCaption(text: string): { caption: string; rest: string } {
  if (text.length <= CAPTION_MAX) return { caption: text, rest: "" };
  const lines = text.split("\n");
  const head: string[] = [];
  const more = "\n(more below)";
  while (lines.length && [...head, lines[0]].join("\n").length + more.length <= CAPTION_MAX)
    head.push(lines.shift() as string);
  if (head.length === 0)
    return { caption: `${text.slice(0, CAPTION_MAX - 3)}...`, rest: text.slice(CAPTION_MAX - 3) };
  return { caption: head.join("\n") + more, rest: lines.join("\n") };
}

/**
 * Sends the morning's alerts, each with its chart card when `cardFor` can draw one and its dressed-up
 * caption when `fancyFor` can write one. A card or caption that fails is reported and the alert goes
 * without it (plain text at worst); a failed send is reported and never stops the rest.
 */
export async function sendAlerts(
  desk: ButtonDesk,
  alerts: Alert[],
  cardFor?: (alert: Alert) => Promise<Uint8Array>,
  fancyFor?: (alert: Alert) => Promise<Fancy | null>,
): Promise<{ sent: number; errors: string[] }> {
  const errors: string[] = [];
  let sent = 0;
  for (const a of alerts) {
    let card: Uint8Array | null = null;
    if (cardFor) {
      try {
        card = await cardFor(a);
      } catch (error) {
        errors.push(`${symbolOf(a.id)}: no chart card (${(error as Error).message}); sent as text`);
      }
    }
    let fancy: Fancy | null = null;
    if (fancyFor) {
      try {
        fancy = await fancyFor(a);
      } catch (error) {
        errors.push(`${symbolOf(a.id)}: plain caption (${(error as Error).message})`);
      }
    }
    try {
      await sendAlert(desk, a.id, a.text, card, fancy);
      sent++;
    } catch (error) {
      errors.push(`${symbolOf(a.id)}: ${(error as Error).message}`);
    }
  }
  return { sent, errors };
}

/** How a tap or reply that failed starts its line in handleUpdates' log. */
export const TAP_FAILED = "tap failed: ";

/** How many of handleUpdates' lines are failures. */
export const tapFailures = (lines: readonly string[]): string[] =>
  lines.filter((l) => l.startsWith(TAP_FAILED));

/**
 * Reads waiting taps and replies once, waiting up to `timeout` seconds for the first, and handles them.
 * Returns one line per thing that happened. The read position is saved after each update, so nothing
 * is handled twice.
 */
export async function handleUpdates(desk: ButtonDesk, timeout = 0): Promise<string[]> {
  const offset = Number(desk.ledger.getState(OFFSET_KEY) ?? 0);
  const updates = await desk.bot.updates(offset, timeout);
  const log: string[] = [];
  for (const u of updates) {
    try {
      const line = await handleUpdate(desk, u);
      if (line) log.push(line);
    } catch (error) {
      log.push(`${TAP_FAILED}${(error as Error).message}`);
    }
    desk.ledger.setState(OFFSET_KEY, String(u.update_id + 1));
  }
  return log;
}

/**
 * handleUpdates for a run: never throws. When Telegram can't be read, `unread` says why. A Kill switch
 * tap may then be waiting unseen, so the run must send no new ideas (it is watch-only).
 */
export async function readTaps(desk: ButtonDesk): Promise<{ lines: string[]; unread: string | null }> {
  try {
    return { lines: await handleUpdates(desk), unread: null };
  } catch (error) {
    return { lines: [], unread: (error as Error).message };
  }
}

export async function handleUpdate(desk: ButtonDesk, u: TgUpdate): Promise<string | null> {
  if (u.callback_query) return handleTap(desk, u.callback_query);
  if (u.message) return handleMessage(desk, u.message);
  return null;
}

async function handleTap(
  desk: ButtonDesk,
  tap: NonNullable<TgUpdate["callback_query"]>,
): Promise<string | null> {
  const { ledger, chatId } = desk;
  // The answer only stops the phone's spinner. A tap the quick-tap job already answered, or one too old
  // to answer, must not stop the logging and the follow-up question after it.
  const bot = {
    answerTap: (id: string, text: string) => desk.bot.answerTap(id, text).catch(() => undefined),
    setButtons: desk.bot.setButtons.bind(desk.bot),
    send: desk.bot.send.bind(desk.bot),
  };
  const message = tap.message;
  if (!message || String(message.chat.id) !== chatId) {
    await bot.answerTap(tap.id, "This desk only takes taps from its owner's chat.");
    return `ignored a tap from chat ${message?.chat.id ?? "unknown"}`;
  }
  const found = ledger.alertMessage(chatId, message.message_id);
  if (found?.kind === "resume" && tap.data === "resume") return resumeTap(desk, tap.id, message.message_id);
  if (found?.kind !== "alert") {
    await bot.answerTap(tap.id, "That alert isn't in this desk's ledger.");
    return null;
  }
  const { alertId } = found;
  const symbol = symbolOf(alertId);
  const test = alertId === TEST_ALERT_ID;

  switch (tap.data) {
    case "details": {
      const detail = test
        ? "Details works. On a real alert, this sends the alert's full text."
        : (ledger.getState(detailKey(alertId)) ?? "This alert's details weren't saved.");
      await bot.answerTap(tap.id, "Details below.");
      await bot.send(chatId, detail);
      return `details for ${symbol}`;
    }
    case "take":
      if (test) {
        await bot.answerTap(tap.id, "Paper trade it works. On a real alert, this logs your paper trade.");
        return "test tap: Paper trade it";
      }
      if (ledger.userAction(alertId)?.action === "paper_trade") {
        await bot.answerTap(tap.id, `Already logged: you paper traded ${symbol}. Nothing is ordered.`);
        return `${symbol} already logged`;
      }
      ledger.addUserAction(alertId, "paper_trade");
      await bot.setButtons(
        chatId,
        message.message_id,
        withLinks(message, [["✓ Paper traded", "done"], KILL]),
      );
      await bot.answerTap(tap.id, `Logged: you paper traded ${symbol}. Your tap places no order.`);
      {
        const ask = await bot.send(
          chatId,
          `Logged ${symbol}. If you placed it yourself, reply to this message with your fill price, and your exit once you're out: "101.25", or "101.25 104.10". Optional, and private: it never goes on the dashboard.`,
          { askReply: "Your fill" },
        );
        ledger.addAlertMessage(chatId, ask, alertId, "fill");
      }
      return `you paper traded ${symbol}`;
    case "pass": {
      if (test) {
        await bot.answerTap(tap.id, "Pass works. On a real alert, this logs your pass and asks why.");
        return "test tap: Pass";
      }
      if (ledger.userAction(alertId)?.action === "pass") {
        await bot.answerTap(tap.id, `Already logged: you passed on ${symbol}.`);
        return `${symbol} already logged`;
      }
      ledger.addUserAction(alertId, "pass");
      await bot.setButtons(chatId, message.message_id, withLinks(message, [["✓ Passed", "done"], KILL]));
      await bot.answerTap(tap.id, `Logged: you passed on ${symbol}.`);
      const ask = await bot.send(
        chatId,
        `Passed on ${symbol}. Reply to this message with a few words why, like "in a meeting" or "already ran". Optional; it is kept with the alert.`,
        { askReply: "Why you passed" },
      );
      ledger.addAlertMessage(chatId, ask, alertId, "why");
      return `you passed on ${symbol}`;
    }
    case "kill":
      if (test) {
        await bot.answerTap(
          tap.id,
          "Kill switch works. On a real alert, this stops all alerts until you run resume.",
        );
        return "test tap: Kill switch";
      }
      // A second tap (or a tap after /kill) changes nothing: the switch is already on.
      if (ledger.getState("kill_switch") === "on") {
        await bot.answerTap(tap.id, "Already logged: the kill switch is on.");
        return `kill switch already on (alert ${symbol})`;
      }
      killSwitchOn(ledger, "phone");
      ledger.addUserAction(alertId, "kill");
      await bot.setButtons(chatId, message.message_id, withLinks(message, [KILLED]));
      await bot.answerTap(tap.id, "Kill switch ON. No new trade ideas.");
      await bot.send(chatId, `${KILL_TEXT}, after a look at what went wrong.\n${BRIDGE_KILL_LINE}`);
      return `KILL SWITCH ON from your phone (alert ${symbol})`;
    default:
      await bot.answerTap(tap.id, "");
      return null;
  }
}

async function handleMessage(desk: ButtonDesk, m: TgMessage): Promise<string | null> {
  const { ledger, bot, chatId } = desk;
  if (String(m.chat.id) !== chatId) return null;
  const text = (m.text ?? "").trim();
  if (/^\/kill(@\w+)?$/i.test(text)) {
    killSwitchOn(ledger, "phone");
    await bot.send(chatId, `${KILL_TEXT}.\n${BRIDGE_KILL_LINE}`);
    return "KILL SWITCH ON from your phone (/kill)";
  }
  if (/^\/resume(@\w+)?$/i.test(text)) return askResume(desk);
  const command = /^\/(ask|watch|unwatch|watchlist|help)(?:@\w+)?(?:\s+(.*))?$/i.exec(text);
  if (command) return stockCommand(desk, (command[1] as string).toLowerCase(), command[2] ?? "");
  const rule = /^\/(rules?)(?:@\w+)?(?:\s+([\s\S]*))?$/i.exec(text);
  if (rule) return ruleCommand(desk, (rule[1] as string).toLowerCase(), (rule[2] ?? "").trim());
  if (/^\/scorecard(@\w+)?$/i.test(text)) {
    await bot.send(chatId, scorecardText(realVsPaper(ledger.myFills(), ledger.tickets())));
    return "sent your real vs paper scorecard";
  }
  const replyTo = m.reply_to_message?.message_id;
  const found = replyTo === undefined ? null : ledger.alertMessage(chatId, replyTo);
  if (found?.kind === "fill" && text) {
    const fill = parseFill(text);
    if (!fill) {
      await bot.send(
        chatId,
        'I could not read that. Reply with a price like "101.25", or entry and exit like "101.25 104.10".',
      );
      return null;
    }
    ledger.saveMyFill(found.alertId, fill.entry, fill.exit);
    const out = fill.exit === null ? "" : `, out at $${fill.exit.toFixed(2)}`;
    await bot.send(chatId, `Noted: in at $${fill.entry.toFixed(2)}${out}.`);
    return `your fill on ${symbolOf(found.alertId)} noted`;
  }
  if (found?.kind === "why" && text) {
    const note = text.slice(0, 500);
    if (ledger.notePass(found.alertId, note)) {
      await bot.send(chatId, "Noted.");
      return `why you passed on ${symbolOf(found.alertId)} noted`;
    }
  }
  return null;
}

/**
 * /resume: asks first, with a Yes button, so a stray message can't turn the kill switch off. Only the
 * latest question counts, and a new kill voids it. It never clears the drawdown halt.
 */
async function askResume(desk: ButtonDesk): Promise<string> {
  const { ledger, bot, chatId } = desk;
  if (ledger.getState("kill_switch") !== "on") {
    const halted = ledger.getState("halted") === "on";
    await bot.send(
      chatId,
      halted
        ? "The kill switch is already off. The desk is still halted after a drawdown: /resume never clears that, only a review on the desk does."
        : "The kill switch is already off.",
    );
    return "/resume: the kill switch was already off";
  }
  const halted = ledger.getState("halted") === "on";
  const id = await bot.send(
    chatId,
    `Turn the kill switch off? New trade ideas start again at the desk's next run.${halted ? " The drawdown halt stays on: only a review on the desk clears it." : ""} Tap Yes to confirm.`,
    { buttons: [RESUME_YES] },
  );
  ledger.addAlertMessage(chatId, id, RESUME_ASK, "resume");
  ledger.setState(RESUME_ASK, String(id));
  return "asked to confirm /resume";
}

/** The Yes tap under the /resume question. */
async function resumeTap(desk: ButtonDesk, tapId: string, messageId: number): Promise<string> {
  const { ledger, bot, chatId } = desk;
  if (ledger.getState(RESUME_ASK) !== String(messageId)) {
    await bot.answerTap(tapId, "This question has expired. Send /resume again.").catch(() => undefined);
    return "an old /resume tap, ignored";
  }
  const said = resumeDesk(ledger, "phone");
  await bot.setButtons(chatId, messageId, [["✓ Resumed", "done"]]);
  await bot.answerTap(tapId, "Kill switch off.").catch(() => undefined);
  await bot.send(chatId, said);
  return "kill switch off from your phone (/resume)";
}

const HELP = [
  "What I understand:",
  "/ask TSLA: a score out of 10, why, and whether a setup exists now",
  "/watch TSLA NVDA: ping me when a watched stock's score moves a lot",
  "/unwatch TSLA: stop watching it",
  "/watchlist: what you're watching",
  "/scorecard: your real fills against the paper trades",
  "/rule buy when ...: a trading rule in plain words, tested by the lab tonight",
  "/rules: the rules you've sent and how each did",
  "/kill: stop all alerts",
  "/resume: turn the kill switch off again (asks you to confirm)",
  "Answers come on the desk's next run: within 15 minutes in market hours, else the next morning scan.",
].join("\n");

const SENTENCE_WORDS = new Set(
  "what is this the how about should i buy sell do you think of it on for and or to me my can will".split(
    " ",
  ),
);

/** /rule <words>: queued for tonight's test. /rules: the list. Paper only. */
async function ruleCommand(desk: ButtonDesk, name: string, rest: string): Promise<string | null> {
  const { ledger, bot, chatId } = desk;
  if (name === "rules" || !rest) {
    await bot.send(chatId, rulesText(ledger));
    return "sent your rules";
  }
  if (!queueRule(ledger, rest)) {
    await bot.send(
      chatId,
      `${RULES.maxQueued} rules are already waiting. Send this one again after tonight's test.`,
    );
    return null;
  }
  await bot.send(
    chatId,
    "Got it. Tonight I'll turn that into a rule, test it on years of prices with the lab's usual checks, and send you the result here. It stays paper only either way.",
  );
  return "queued a rule";
}

/** /ask, /watch, /unwatch, /watchlist and /help: queued here, answered on the desk's next run. */
async function stockCommand(desk: ButtonDesk, name: string, rest: string): Promise<string | null> {
  const { ledger, bot, chatId } = desk;
  const words = rest.split(/[\s,]+/).filter(Boolean);
  // "what is this", "should I buy tsla": a sentence, not a list of tickers.
  if (words.length > 1 && words.some((w) => SENTENCE_WORDS.has(w.toLowerCase()))) {
    await bot.send(
      chatId,
      `Send just the ticker, like /${name} TSLA (several are fine: /${name} TSLA NVDA).`,
    );
    return null;
  }
  const tickers = words.map(parseTicker);
  const bad = words.filter((_, i) => tickers[i] === null);
  const good = tickers.filter((t): t is string => t !== null);
  if (name === "help") {
    await bot.send(chatId, HELP);
    return "sent the command list";
  }
  if (name === "watchlist") {
    const list = watchList(ledger);
    const last = lastScores(ledger);
    await bot.send(
      chatId,
      list.length
        ? `Watching ${list.length} of ${WATCH.maxSymbols}: ${list.map((s) => (last[s] === undefined ? s : `${s} ${last[s].toFixed(2)}`)).join(", ")}. A score move of ${WATCH.moveBy} points sends a ping, at most ${WATCH.maxPerDay} a day, inside the daily alert limit.`
        : "Your watch list is empty. Add stocks with /watch TSLA NVDA.",
    );
    return "sent the watch list";
  }
  if (good.length === 0) {
    await bot.send(
      chatId,
      bad.length
        ? `"${bad.join(" ")}" doesn't look like a ticker. Try /${name} TSLA.`
        : `Which stock? Try /${name} TSLA.`,
    );
    return null;
  }
  const skipped = bad.length ? ` (skipped ${bad.join(", ")}: not tickers)` : "";
  if (name === "ask") {
    const queued = good.filter((s) => queueAsk(ledger, s));
    const full = good.filter((s) => !queued.includes(s));
    await bot.send(
      chatId,
      `${queued.length ? `Got it: I'll check ${queued.join(", ")} on the desk's next run and reply here.` : ""}${full.length ? ` The question list is full, so not ${full.join(", ")}: ask again after the next run.` : ""}${skipped}`.trim(),
    );
    return `queued /ask ${queued.join(" ")}`;
  }
  if (name === "watch") {
    const { added, full } = watch(ledger, good);
    const already = good.filter((s) => !added.includes(s) && watchList(ledger).includes(s));
    await bot.send(
      chatId,
      [
        added.length
          ? `Watching ${added.join(", ")}. Its first check sets the starting score; a move of ${WATCH.moveBy} points from there sends a ping.`
          : "",
        already.length ? `Already watching ${already.join(", ")}.` : "",
        full ? `The watch list is full at ${WATCH.maxSymbols}: /unwatch one first.` : "",
        skipped,
      ]
        .filter(Boolean)
        .join(" "),
    );
    return `watching ${added.join(" ")}`;
  }
  const gone = good.filter((s) => unwatch(ledger, s));
  await bot.send(
    chatId,
    gone.length ? `Stopped watching ${gone.join(", ")}.` : `${good.join(", ")} wasn't on your watch list.`,
  );
  return `unwatched ${gone.join(" ")}`;
}

/** Reads "101.25", "$101.25", or an entry and exit like "101.25 104.10" or "101.25 -> 104.10". */
export function parseFill(text: string): { entry: number; exit: number | null } | null {
  const m = /^\$?(\d+(?:\.\d+)?)(?:\s*(?:,|\/|to|->|→|-|\s)\s*\$?(\d+(?:\.\d+)?))?$/i.exec(text.trim());
  if (!m) return null;
  const entry = Number(m[1]);
  const exit = m[2] === undefined ? null : Number(m[2]);
  if (!(entry > 0) || (exit !== null && !(exit > 0))) return null;
  return { entry, exit };
}
