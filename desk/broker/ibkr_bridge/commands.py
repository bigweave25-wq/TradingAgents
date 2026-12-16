"""Phone control for the bridge on a server: /status, /stop, /resume and /flatten in Telegram.

It uses its own bot (BRIDGE_TELEGRAM_BOT_TOKEN, made with @BotFather), not the desk's: the desk's taps job
already reads the desk bot's messages, and Telegram gives each bot's messages to one reader only. Commands
count only from your chat (TELEGRAM_CHAT_ID); anything else is ignored.

  /status   today's tickets and how each stands
  /stop     kill switch on: unfilled entries are cancelled, nothing new is sent (stops stay at IBKR)
  /resume   kill switch off
  /flatten  cancel everything the bridge sent today and close its shares at market
"""

from __future__ import annotations

import json
import urllib.parse
import urllib.request

COMMANDS = ("/status", "/stop", "/resume", "/flatten")


class TelegramCommands:
    def __init__(self, token: str, chat_id: str):
        self.token = token
        self.chat_id = str(chat_id)
        self.offset: int | None = None

    def _call(self, method: str, params: dict) -> dict:
        url = f"https://api.telegram.org/bot{self.token}/{method}?{urllib.parse.urlencode(params)}"
        with urllib.request.urlopen(url, timeout=15) as r:
            return json.loads(r.read())

    def skip_backlog(self) -> None:
        """Ignores commands sent before the bridge started, so an old /flatten is never acted on."""
        try:
            updates = self._call("getUpdates", {"timeout": 0, "offset": -1}).get("result", [])
            if updates:
                self.offset = updates[-1]["update_id"] + 1
        except Exception:  # noqa: BLE001
            pass

    def poll(self) -> list[str]:
        """New commands from your chat, oldest first. Never raises: a Telegram outage must not stop trading."""
        params = {"timeout": 0}
        if self.offset is not None:
            params["offset"] = self.offset
        try:
            updates = self._call("getUpdates", params).get("result", [])
        except Exception:  # noqa: BLE001
            return []
        out = []
        for u in updates:
            self.offset = u["update_id"] + 1
            msg = u.get("message") or {}
            if str((msg.get("chat") or {}).get("id")) != self.chat_id:
                continue
            word = (msg.get("text") or "").strip().split("@")[0].split(" ")[0].lower()
            if word in COMMANDS:
                out.append(word)
        return out

    def reply(self, text: str) -> None:
        try:
            self._call("sendMessage", {"chat_id": self.chat_id, "text": text[:4000]})
        except Exception:  # noqa: BLE001
            pass


def from_env(env: dict[str, str]) -> TelegramCommands | None:
    token, chat = env.get("BRIDGE_TELEGRAM_BOT_TOKEN", "").strip(), env.get("TELEGRAM_CHAT_ID", "").strip()
    return TelegramCommands(token, chat) if token and chat else None
