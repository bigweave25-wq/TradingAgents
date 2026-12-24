"""Part 3: public headlines and a simple word score.

No AI and no cost: a headline gains a point for each hopeful word and loses one for each worrying word. That is
crude, so the score is shown as context and never triggers a trade. Headlines are written by strangers: they are
stored as text, trimmed, and never followed as instructions. There is no free archive of past headlines, so the
desk counts one only from the hour it first saw it and cannot backtest news yet.
"""

import re
import time
import urllib.request
import xml.etree.ElementTree as ET
from html import unescape

from .store import HOUR, Store

GOOD = {"surge", "surges", "rally", "rallies", "soars", "gain", "gains", "record", "approval", "approves", "approved", "inflows", "adoption", "upgrade", "rebound", "rebounds", "jumps", "bullish", "wins"}
BAD = {"crash", "crashes", "plunge", "plunges", "hack", "hacked", "exploit", "exploited", "lawsuit", "sues", "fraud", "outflows", "ban", "bans", "bankruptcy", "liquidation", "liquidations", "slump", "slumps", "drops", "falls", "tumbles", "bearish", "scam", "stolen", "probe"}
COINS = {
    "BTC/USD": {"bitcoin", "btc"}, "ETH/USD": {"ethereum", "ether", "eth"}, "LTC/USD": {"litecoin", "ltc"},
    "LINK/USD": {"chainlink"}, "SOL/USD": {"solana"}, "DOGE/USD": {"dogecoin", "doge"},
}
MAX_BYTES = 3_000_000


def words(title: str) -> set[str]:
    return set(re.findall(r"[a-z]+", title.lower()))


def score(title: str) -> int:
    w = words(title)
    return len(w & GOOD) - len(w & BAD)


def tidy(text: str) -> str:
    return re.sub(r"\s+", " ", re.sub(r"<[^>]*>|[\x00-\x1f\x7f]", " ", unescape(text or ""))).strip()[:200]


def parse(xml: bytes, source: str) -> list[dict]:
    if b"<!DOCTYPE" in xml[:2000].upper() or b"<!ENTITY" in xml.upper():
        raise ValueError("the feed declares its own entities, so it was not read")
    out = []
    for item in ET.fromstring(xml).iter("item"):
        title, link = tidy(item.findtext("title")), (item.findtext("link") or "").strip()
        if title and link.startswith("https://"):
            w = words(title)
            coins = ",".join(sorted(s for s, names in COINS.items() if w & names))
            out.append({"link": link[:500], "source": source, "title": title, "published": tidy(item.findtext("pubDate"))[:40], "score": score(title), "coins": coins})
    return out


def update(store: Store, config: dict, log=print) -> dict:
    report, now = {}, int(time.time() * 1000)
    for url in config["news"]["feeds"]:
        source = url.split("/")[2].removeprefix("www.")
        try:
            req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0 (feed reader)"})
            with urllib.request.urlopen(req, timeout=30) as r:  # noqa: S310 (https addresses from config.json)
                items = parse(r.read(MAX_BYTES), source)
            for i in items:
                store.db.execute(
                    "INSERT OR IGNORE INTO news VALUES (?, ?, ?, ?, ?, ?, ?)",
                    [i["link"], i["source"], i["title"], i["published"], now, i["score"], i["coins"]],
                )
            report[source] = {"headlines": len(items)}
        except Exception as e:  # One dead feed must not stop the rest; the report names it.
            report[source] = {"error": type(e).__name__}
        log(f"news {source}: {report[source]}")
    return report


def mood(store: Store, now_ms: int, hours: int = 24) -> dict:
    rows = store.db.execute(
        "SELECT source, title, score FROM news WHERE first_seen > ? AND first_seen <= ? ORDER BY abs(score) DESC, title",
        [now_ms - hours * HOUR, now_ms],
    ).fetchall()
    return {"headlines": len(rows), "score": sum(r[2] for r in rows), "strongest": [r for r in rows if r[2]][:3]}
