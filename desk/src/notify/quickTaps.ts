// Answers your Paper trade it, Pass, Kill switch and Details taps within seconds, so the phone stops spinning,
// without touching the ledger. It runs as its own GitHub job beside the desk's runs and only peeks at
// Telegram's queue: it reads waiting taps without marking them read, so the desk's next run still finds
// each one and logs it as before (handleUpdates in buttons.ts). Nothing here can trade.
//
// It is also how a Kill switch tap reaches the IBKR bridge on a server, which only downloads the morning
// ledger: with `stopAtKill`, the first Kill tap (or /kill) from your chat not handed on before ends the
// loop, and the workflow uploads a `bridge-kill` artifact that the bridge checks before every pass
// (desk/broker/ibkr_bridge/phone_kill.py). It has no ledger, so a Kill tap on the test alert stops the bridge too: the safe side.

import { isFatal, type Telegram, TelegramError, type TgUpdate } from "./telegram.ts";

/** Failed looks in a row before the job gives up and fails, so a broken bot never sits green for hours. */
export const QUICK_MAX_FAILURES = 5;

/** What the phone shows at once. The desk's own run logs the tap and updates the buttons after. */
export const QUICK_REPLIES: Record<string, string> = {
  take: "Got it. The desk logs your paper trade at its next run (every 15 minutes in market hours). Your tap places no order.",
  pass: "Got it. The desk logs your pass at its next run, then asks why.",
  kill: "Kill switch received. The IBKR bridge stops within about a minute; the desk's switch takes effect at its next run, before that run sends any alert.",
  resume:
    "Got it. If this is your latest /resume question, the kill switch goes off at the desk's next run (within 15 minutes in market hours).",
  details:
    "The full details come in a message at the desk's next run (within 15 minutes in market hours). Open card shows them now.",
};

export interface QuickTapOptions {
  bot: Telegram;
  /** Your chat: taps from any other chat are left for the desk to turn away. */
  chatId: string;
  /** When to stop. */
  until: Date;
  /** Seconds between looks at the queue. */
  every?: number;
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
  /**
   * Called with its key on the first Kill tap or /kill from your chat; the loop then ends so it can be
   * handed on. A Kill whose key is in `handed` was handed on already and is only answered.
   */
  stopAtKill?: (key: string) => void;
  handed?: ReadonlySet<string>;
}

const KILL_COMMAND = /^\/kill(@\w+)?$/i;

/** A Kill switch tap or a typed /kill, from your chat. */
const isKill = (u: TgUpdate, chatId: string): boolean => {
  const tap = u.callback_query;
  if (tap) return tap.data === "kill" && String(tap.message?.chat.id) === chatId;
  const m = u.message;
  return !!m && String(m.chat.id) === chatId && KILL_COMMAND.test((m.text ?? "").trim());
};

/**
 * Answers each new tap from your chat once, until `until` (or, with `stopAtKill`, until the first Kill).
 * Returns how many it answered. A failed look
 * (a network blip, or the desk reading the queue at the same moment) waits a little and tries again.
 * It gives up with an error after QUICK_MAX_FAILURES failed looks in a row, and at once when Telegram
 * turns the bot away (a bad token: 401, 403), so the job fails instead of staying green.
 */
export async function answerTapsQuickly(opts: QuickTapOptions): Promise<number> {
  const { bot, chatId, until } = opts;
  const every = (opts.every ?? 2) * 1000;
  const now = opts.now ?? (() => new Date());
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const seen = new Set<string>();
  let answered = 0;
  let failures = 0;
  while (now() < until) {
    let updates: TgUpdate[];
    try {
      updates = await bot.peek();
      failures = 0;
    } catch (error) {
      failures++;
      const why = (error as Error).message;
      if (isFatal(error))
        throw new TelegramError(`Tap answers stopped: ${why}`, (error as TelegramError).status);
      if (failures >= QUICK_MAX_FAILURES)
        throw new TelegramError(`Tap answers stopped after ${failures} failed looks in a row: ${why}`);
      await sleep(Math.min(30_000, every * failures));
      continue;
    }
    for (const u of updates) {
      const tap = u.callback_query;
      const key = tap ? tap.id : `update:${u.update_id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const text = tap && String(tap.message?.chat.id) === chatId ? QUICK_REPLIES[tap.data ?? ""] : undefined;
      if (tap && text !== undefined) {
        try {
          await bot.answerTap(tap.id, text);
          answered++;
        } catch {
          // Too old to answer (it was waiting before this started): the desk logs it all the same.
        }
      }
      if (opts.stopAtKill && isKill(u, chatId) && !opts.handed?.has(key)) {
        opts.stopAtKill(key);
        return answered;
      }
    }
    await sleep(every);
  }
  return answered;
}
