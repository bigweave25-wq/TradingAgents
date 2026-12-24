"""Part 9: Telegram, through the stock desk's own bot. Off until it is switched on in two places:
telegram.enabled in config.json, and CRYPTO_DESK_TELEGRAM=on where the desk runs."""

import json
import os
import urllib.request


def send(text: str, config: dict, env=os.environ, post=None) -> str:
    """Says what happened: "off", "no bot set", "sent" or "failed". The token never reaches a log."""
    if not (config["enabled"] and config["telegram"]["enabled"] and env.get("CRYPTO_DESK_TELEGRAM") == "on"):
        return "off"
    token, chat = env.get("TELEGRAM_BOT_TOKEN"), env.get("TELEGRAM_CHAT_ID")
    if not token or not chat:
        return "no bot set"
    body = json.dumps({"chat_id": chat, "text": text[:4000], "disable_web_page_preview": True}).encode()
    req = urllib.request.Request(f"https://api.telegram.org/bot{token}/sendMessage", data=body, headers={"Content-Type": "application/json"})
    try:
        with (post or urllib.request.urlopen)(req, timeout=20) as r:
            return "sent" if json.loads(r.read()).get("ok") else "failed"
    except Exception:  # The error text can hold the address, and the address holds the token.
        return "failed"
