// Phone alerts through a Telegram bot (blueprint.md step 2). The bot token comes from
// TELEGRAM_BOT_TOKEN and your chat from TELEGRAM_CHAT_ID, both read from .env by `npm run desk`.
// Every call goes through alertFetch in core/guard.ts: only the bot calls listed there, GET except a
// text message or a chart card, which are POSTed. Nothing here can trade.
import { type AlertInit, alertFetch } from "../core/guard.ts";
import { chunk } from "./outbox.ts";

/** A failed bot call. `status` is Telegram's HTTP status, or null when Telegram could not be reached. */
export class TelegramError extends Error {
  readonly status: number | null;
  constructor(message: string, status: number | null = null) {
    super(message);
    this.status = status;
  }
}

/**
 * A long text sent in parts where a later part failed: the first `sent` of `total` parts are on the
 * phone. Sending the whole text again would repeat them.
 */
export class PartialSendError extends TelegramError {
  readonly sent: number;
  readonly total: number;
  constructor(cause: TelegramError, sent: number, total: number) {
    super(`${cause.message} (part ${sent + 1} of ${total}; the first ${sent} went)`, cause.status);
    this.sent = sent;
    this.total = total;
  }
}

type Fetcher = (url: string, init?: AlertInit) => Promise<Response>;

/** Telegram's limit on one text message. */
export const TEXT_MAX = 4096;

/** Tries after the first, on a network error, a Telegram server error (5xx) or "too many requests" (429). */
export const RETRIES = 3;

/** The longest "retry after" the desk waits out; a longer one is reported as a failure. */
const MAX_WAIT_MS = 60_000;

/** The bot calls sent as POST with a form body: long texts don't fit in a URL. */
const POST_FORM = new Set(["sendMessage"]);

/** A bad token or a blocked bot: no retry helps, so a job that only polls should stop. */
export const isFatal = (error: unknown): boolean =>
  error instanceof TelegramError && error.status !== null && [401, 403, 404].includes(error.status);

/** Telegram HTML as plain text: tags dropped, the few entities turned back into characters. */
export function stripHtml(text: string): string {
  return text
    .replace(/<[^>]*>/g, "")
    .replace(/&(lt|gt|quot|#39|amp);/g, (_, e: string) =>
      e === "lt" ? "<" : e === "gt" ? ">" : e === "quot" ? '"' : e === "#39" ? "'" : "&",
    );
}

/** A tap button ([label, data sent back when tapped]) or a link button that opens a page. */
export type Button = [label: string, data: string] | { text: string; url: string };
/** Buttons under a message: one row, or several rows. */
export type Buttons = Button[] | Button[][];

export interface TgChat {
  id: number;
  type: string;
  first_name?: string;
  last_name?: string;
  username?: string;
  title?: string;
}

export interface TgMessage {
  message_id: number;
  chat: TgChat;
  from?: { id: number };
  text?: string;
  reply_to_message?: { message_id: number };
  reply_markup?: { inline_keyboard?: { text: string; url?: string; callback_data?: string }[][] };
}

export interface TgUpdate {
  update_id: number;
  message?: TgMessage;
  edited_message?: TgMessage;
  my_chat_member?: { chat: TgChat };
  callback_query?: { id: string; from: { id: number }; message?: TgMessage; data?: string };
}

const ALLOWED_UPDATES = JSON.stringify(["message", "callback_query"]);

const isRows = (b: Buttons): b is Button[][] => Array.isArray(b[0]) && typeof b[0][0] !== "string";
const button = (b: Button) => (Array.isArray(b) ? { text: b[0], callback_data: b[1] } : b);
const keyboard = (buttons: Buttons) =>
  JSON.stringify({ inline_keyboard: (isRows(buttons) ? buttons : [buttons]).map((row) => row.map(button)) });

/** Telegram's limit on a photo caption. */
export const CAPTION_MAX = 1024;

export interface Chat {
  id: number;
  name: string;
  type: string;
}

/** The bot token from the environment (either case of the name), or null. */
export function telegramToken(env: NodeJS.ProcessEnv = process.env): string | null {
  const token = (env.TELEGRAM_BOT_TOKEN ?? env.telegram_bot_token ?? "").trim();
  return token || null;
}

export function telegramChatId(env: NodeJS.ProcessEnv = process.env): string | null {
  const id = (env.TELEGRAM_CHAT_ID ?? env.telegram_chat_id ?? "").trim();
  return id || null;
}

export class Telegram {
  private readonly token: string;
  private readonly fetcher: Fetcher;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(
    token: string,
    fetcher: Fetcher = alertFetch,
    sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
  ) {
    this.token = token;
    this.fetcher = fetcher;
    this.sleep = sleep;
  }

  /**
   * One bot call. A network error, a 5xx or a 429 is tried again up to RETRIES times, after Telegram's
   * retry_after when it gives one, else after 1, 2 and 4 seconds. Anything else (400, 401, 403...) fails
   * at once: trying again would only repeat it.
   */
  private async call<T>(method: string, params: Record<string, string> = {}, upload?: FormData): Promise<T> {
    const form = !upload && POST_FORM.has(method);
    // A photo upload keeps its other fields in the URL; a text message sends them all in the body.
    const query = form ? "" : new URLSearchParams(params).toString();
    const url = `https://api.telegram.org/bot${this.token}/${method}${query ? `?${query}` : ""}`;
    const init: AlertInit | undefined = upload
      ? { method: "POST", body: upload }
      : form
        ? {
            method: "POST",
            body: new URLSearchParams(params).toString(),
            headers: { "content-type": "application/x-www-form-urlencoded" },
          }
        : undefined;
    for (let attempt = 0; ; attempt++) {
      const wait = (ms: number) => attempt < RETRIES && ms <= MAX_WAIT_MS;
      let res: Response;
      try {
        res = await this.fetcher(url, init);
      } catch (error) {
        const backoff = 1000 * 2 ** attempt;
        if (wait(backoff)) {
          await this.sleep(backoff);
          continue;
        }
        // Never echo the URL: it holds the token.
        throw new TelegramError(`could not reach Telegram (${(error as Error).name})`);
      }
      const body = (await res.json().catch(() => null)) as {
        ok?: boolean;
        result?: T;
        description?: string;
        parameters?: { retry_after?: number };
      } | null;
      if (body?.ok) return body.result as T;
      const after = body?.parameters?.retry_after;
      const pause = res.status === 429 && after && after > 0 ? after * 1000 : 1000 * 2 ** attempt;
      if ((res.status === 429 || res.status >= 500) && wait(pause)) {
        await this.sleep(pause);
        continue;
      }
      const why = body?.description ?? `HTTP ${res.status}`;
      const hint = res.status === 401 ? " Check TELEGRAM_BOT_TOKEN against @BotFather." : "";
      throw new TelegramError(`Telegram ${method} failed: ${why}.${hint}`, res.status);
    }
  }

  /** The bot's @username, which also proves the token works. */
  async botName(): Promise<string> {
    const me = await this.call<{ username?: string; first_name?: string }>("getMe");
    return me.username ? `@${me.username}` : (me.first_name ?? "your bot");
  }

  /** Everyone who has messaged the bot recently, newest last. Telegram keeps these about a day. */
  async recentChats(): Promise<Chat[]> {
    const updates = await this.call<TgUpdate[]>("getUpdates", { limit: "100" });
    const chats = new Map<number, Chat>();
    for (const u of updates) {
      const c =
        u.message?.chat ??
        u.edited_message?.chat ??
        u.my_chat_member?.chat ??
        u.callback_query?.message?.chat;
      if (!c) continue;
      const person = [c.first_name, c.last_name].filter(Boolean).join(" ");
      const name = c.title ?? (person || (c.username ? `@${c.username}` : String(c.id)));
      chats.delete(c.id);
      chats.set(c.id, {
        id: c.id,
        name: c.username && !c.title ? `${name} (@${c.username})` : name,
        type: c.type,
      });
    }
    return [...chats.values()];
  }

  /**
   * Sends text, with tap buttons or a reply box if asked, and returns the new message's ID. A text over
   * Telegram's 4096 characters goes as several messages, split at blank lines, then line breaks (as HTML,
   * never inside a tag or entity); the buttons ride on the last one, whose ID is returned. A part Telegram can't
   * read as HTML goes again as plain text, so nothing is lost.
   */
  async send(
    chatId: string,
    text: string,
    options: { buttons?: Buttons; askReply?: string; html?: boolean } = {},
  ): Promise<number> {
    const parts = text.length > TEXT_MAX ? chunk([text], TEXT_MAX, options.html === true) : [text];
    let id = 0;
    for (const [i, part] of parts.entries()) {
      const params: Record<string, string> = {
        chat_id: chatId,
        text: part,
        disable_web_page_preview: "true",
      };
      if (i === parts.length - 1) {
        if (options.buttons) params.reply_markup = keyboard(options.buttons);
        else if (options.askReply !== undefined)
          params.reply_markup = JSON.stringify({
            force_reply: true,
            input_field_placeholder: options.askReply,
          });
      }
      try {
        id = await this.sendOne(params, options.html === true);
      } catch (error) {
        if (i > 0 && error instanceof TelegramError) throw new PartialSendError(error, i, parts.length);
        throw error;
      }
    }
    return id;
  }

  /** One sendMessage; as HTML when asked, and again as plain text if Telegram can't parse the HTML. */
  private async sendOne(params: Record<string, string>, asHtml: boolean): Promise<number> {
    if (!asHtml) return (await this.call<{ message_id: number }>("sendMessage", params)).message_id;
    try {
      return (await this.call<{ message_id: number }>("sendMessage", { ...params, parse_mode: "HTML" }))
        .message_id;
    } catch (error) {
      if (!(error instanceof TelegramError && error.status === 400 && /parse entities/i.test(error.message)))
        throw error;
      const plain = { ...params, text: stripHtml(params.text ?? "") };
      return (await this.call<{ message_id: number }>("sendMessage", plain)).message_id;
    }
  }

  /**
   * Sends a PNG as a photo with a caption (Telegram allows 1024 characters) and tap buttons, and
   * returns the new message's ID. The image is uploaded; everything else rides in the URL.
   * With `html`, the caption is Telegram HTML (bold, italics) and must fit whole: it is never cut.
   */
  async sendPhoto(
    chatId: string,
    png: Uint8Array,
    caption: string,
    buttons?: Buttons,
    html = false,
  ): Promise<number> {
    const params: Record<string, string> = {
      chat_id: chatId,
      caption: html ? caption : caption.slice(0, CAPTION_MAX),
    };
    if (html) params.parse_mode = "HTML";
    if (buttons) params.reply_markup = keyboard(buttons);
    const form = new FormData();
    form.append("photo", new Blob([png], { type: "image/png" }), "card.png");
    const sent = await this.call<{ message_id: number }>("sendPhoto", params, form);
    return sent.message_id;
  }

  /**
   * Taps and messages after `offset`, waiting up to `timeout` seconds for the first one. Telegram serves
   * one reader at a time; if the quick-tap job is looking at that moment, this waits a second and tries
   * again.
   */
  async updates(offset: number, timeout: number): Promise<TgUpdate[]> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.call<TgUpdate[]>("getUpdates", {
          offset: String(offset),
          timeout: String(timeout),
          allowed_updates: ALLOWED_UPDATES,
        });
      } catch (error) {
        if (attempt >= 3 || !/conflict/i.test((error as Error).message)) throw error;
        await this.sleep(1000 * attempt);
      }
    }
  }

  /**
   * The taps and messages waiting now, without marking them read (no offset), so the desk's next run
   * still gets every one. Same update types as `updates`: Telegram remembers the last list it was given.
   */
  peek(): Promise<TgUpdate[]> {
    return this.call<TgUpdate[]>("getUpdates", { timeout: "0", allowed_updates: ALLOWED_UPDATES });
  }

  /** Acknowledges a tap; Telegram shows `text` briefly on the phone. */
  async answerTap(tapId: string, text: string): Promise<void> {
    await this.call("answerCallbackQuery", { callback_query_id: tapId, text });
  }

  async setButtons(chatId: string, messageId: number, buttons: Buttons): Promise<void> {
    await this.call("editMessageReplyMarkup", {
      chat_id: chatId,
      message_id: String(messageId),
      reply_markup: keyboard(buttons),
    });
  }
}

/**
 * Sends each chat that messaged the bot its own chat ID, in Telegram. For setting up from a phone or
 * from CI, where printing the ID would put it in a log. Returns how many chats were sent one.
 */
export async function tellChatIds(bot: Telegram): Promise<number> {
  const chats = await bot.recentChats();
  for (const c of chats) {
    await bot.send(
      String(c.id),
      `Your chat ID with this bot is ${c.id}\nSave it as TELEGRAM_CHAT_ID: in .env, or as a GitHub repository secret.`,
    );
  }
  return chats.length;
}

export const TEST_ALERT = [
  "TEST ALERT from the trading desk",
  "If you can read this on your phone, alerts are connected.",
  "The chart is SPY's real recent prices with made-up levels; real alerts carry the idea's own levels.",
  "Real alerts arrive here after each morning scan, in the same format as the terminal.",
  "Paper only: nothing is ordered.",
].join("\n");
