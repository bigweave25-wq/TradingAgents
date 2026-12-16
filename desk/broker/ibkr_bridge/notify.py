"""Telegram lines for the bridge: through its own bot (BRIDGE_TELEGRAM_BOT_TOKEN) when set, so its notices and
your /commands share one chat, otherwise through the desk's bot (TELEGRAM_BOT_TOKEN). Chat: TELEGRAM_CHAT_ID.

The variables come from the environment, or from the repository's .env, the same file `npm run desk` reads.
A failed message never stops trading: the order matters more than the notice.
"""

from __future__ import annotations

import json
import os
import urllib.request
from pathlib import Path


def read_env_file(path: Path) -> dict[str, str]:
    out: dict[str, str] = {}
    if not path.exists():
        return out
    for line in path.read_text().splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        k, v = line.split("=", 1)
        out[k.strip()] = v.strip().strip('"').strip("'")
    return out


def load_env(env_file: Path) -> dict[str, str]:
    """The repository's .env, with real environment variables taking precedence."""
    return {**read_env_file(env_file), **os.environ}


def telegram(env: dict[str, str]):
    token = (env.get("BRIDGE_TELEGRAM_BOT_TOKEN") or env.get("TELEGRAM_BOT_TOKEN") or "").strip()
    chat = env.get("TELEGRAM_CHAT_ID", "").strip()
    if not token or not chat:
        return lambda _text: None

    def send(text: str) -> None:
        req = urllib.request.Request(
            f"https://api.telegram.org/bot{token}/sendMessage",
            data=json.dumps({"chat_id": chat, "text": text}).encode(),
            headers={"Content-Type": "application/json"},
        )
        try:
            urllib.request.urlopen(req, timeout=10).read()
        except Exception as e:  # noqa: BLE001
            print(f"(Telegram message not sent: {type(e).__name__})")

    return send
