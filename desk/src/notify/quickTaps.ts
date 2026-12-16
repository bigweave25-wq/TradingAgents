// Answers your Paper trade it, Pass, Kill switch and Details taps within seconds, so the phone stops spinning,
// without touching the ledger. It runs as its own GitHub job beside the desk's runs and only peeks at
// Telegram's queue: it reads waiting taps without marking them read, so the desk's next run still finds
// each one and logs it as before (handleUpdates in buttons.ts). Nothing here can trade.

import { isFatal, type Telegram, TelegramError, type TgUpdate } from "./telegram.ts";

/** Failed looks in a row before the job gives up and fails, so a broken bot never sits green for hours. */
export const QUICK_MAX_FAILURES = 5;

/** What the phone shows at once. The desk's own run logs the tap and updates the buttons after. */
export const QUICK_REPLIES: Record<string, string> = {
  take: "Got it. The desk logs your paper trade at its next run (every 15 minutes in market hours). Your tap places no order.",
  pass: "Got it. The desk logs your pass at its next run, then asks why.",
  kill: "Kill switch received. It takes effect at the desk's next run, before that run sends any alert. IBKR orders: send /stop to the bridge bot.",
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
}

/**
 * Answers each new tap from your chat once, until `until`. Returns how many it answered. A failed look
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
      if (!tap || seen.has(tap.id)) continue;
      seen.add(tap.id);
      if (!tap.message || String(tap.message.chat.id) !== chatId) continue;
      const text = QUICK_REPLIES[tap.data ?? ""];
      if (text === undefined) continue;
      try {
        await bot.answerTap(tap.id, text);
        answered++;
      } catch {
        // Too old to answer (it was waiting before this started): the desk logs it all the same.
      }
    }
    await sleep(every);
  }
  return answered;
}
