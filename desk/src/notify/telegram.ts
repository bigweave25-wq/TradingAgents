// Phone alerts through a Telegram bot (blueprint.md step 2). The bot token comes from
// TELEGRAM_BOT_TOKEN and your chat from TELEGRAM_CHAT_ID, both read from .env by `npm run desk`.
// Every call goes through alertFetch in core/guard.ts: GET only, and only getMe, getUpdates and
// sendMessage. Nothing here can trade.
import { alertFetch } from "../core/guard.ts";

export class TelegramError extends Error {}

type Fetcher = (url: string) => Promise<Response>;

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

  constructor(token: string, fetcher: Fetcher = alertFetch) {
    this.token = token;
    this.fetcher = fetcher;
  }

  private async call<T>(method: string, params: Record<string, string> = {}): Promise<T> {
    const query = new URLSearchParams(params).toString();
    const url = `https://api.telegram.org/bot${this.token}/${method}${query ? `?${query}` : ""}`;
    let res: Response;
    try {
      res = await this.fetcher(url);
    } catch (error) {
      // Never echo the URL: it holds the token.
      throw new TelegramError(`could not reach Telegram (${(error as Error).name})`);
    }
    const body = (await res.json().catch(() => null)) as {
      ok?: boolean;
      result?: T;
      description?: string;
    } | null;
    if (!body?.ok) {
      const why = body?.description ?? `HTTP ${res.status}`;
      const hint = res.status === 401 ? " Check TELEGRAM_BOT_TOKEN against @BotFather." : "";
      throw new TelegramError(`Telegram ${method} failed: ${why}.${hint}`);
    }
    return body.result as T;
  }

  /** The bot's @username, which also proves the token works. */
  async botName(): Promise<string> {
    const me = await this.call<{ username?: string; first_name?: string }>("getMe");
    return me.username ? `@${me.username}` : (me.first_name ?? "your bot");
  }

  /** Everyone who has messaged the bot recently, newest last. Telegram keeps these about a day. */
  async recentChats(): Promise<Chat[]> {
    type Update = {
      message?: { chat: TgChat };
      edited_message?: { chat: TgChat };
      my_chat_member?: { chat: TgChat };
    };
    type TgChat = {
      id: number;
      type: string;
      first_name?: string;
      last_name?: string;
      username?: string;
      title?: string;
    };
    const updates = await this.call<Update[]>("getUpdates", { limit: "100" });
    const chats = new Map<number, Chat>();
    for (const u of updates) {
      const c = u.message?.chat ?? u.edited_message?.chat ?? u.my_chat_member?.chat;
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

  async send(chatId: string, text: string): Promise<void> {
    // Telegram caps a message at 4096 characters.
    await this.call("sendMessage", {
      chat_id: chatId,
      text: text.length > 4096 ? `${text.slice(0, 4093)}...` : text,
      disable_web_page_preview: "true",
    });
  }
}

export const TEST_ALERT = [
  "TEST ALERT from the trading desk",
  "If you can read this on your phone, alerts are connected.",
  "Real alerts arrive here after each morning scan, in the same format as the terminal.",
  "Paper only: nothing is ordered.",
].join("\n");
