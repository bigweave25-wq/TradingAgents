"""Download price history from Alpaca into the desk's offline cache (DESK_OFFLINE_BARS) layout.

  python3 .github/scripts/bars-fetch.py <out_dir> <request.json>

request.json: {"daily": {"symbols": [...], "from": "YYYY-MM-DD", "indexes": ["sp500", "sp400", "sp600"]},
               "minute": {"symbols": [...], "from": "YYYY-MM-DD"}}
"indexes" adds today's members of those S&P indexes (read from Wikipedia) to the daily symbols and writes
<out>/universe.json: {SYM: "large" | "mid" | "small"}. Today's members only, so a backtest on them has
survivorship bias (stocks that fell out of the index or died are missing).

Writes <out>/daily/<SYM>.json as [{date, open, high, low, close, volume}] (split and dividend adjusted,
date = New York session date) and <out>/minute/<SYM>/<YYYY-MM-DD>.json as [{t, open, high, low, close,
volume}] (split adjusted, 04:00-16:00 New York). Keys come from ALPACA_API_KEY_ID and ALPACA_API_SECRET_KEY.
Standard library only. Never prints the keys.
"""

import json
import os
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime
from zoneinfo import ZoneInfo

NY = ZoneInfo("America/New_York")
BASE = "https://data.alpaca.markets/v2/stocks/bars"


def get(params):
    url = f"{BASE}?{urllib.parse.urlencode(params)}"
    headers = {
        "APCA-API-KEY-ID": os.environ["ALPACA_API_KEY_ID"],
        "APCA-API-SECRET-KEY": os.environ["ALPACA_API_SECRET_KEY"],
        "Accept": "application/json",
    }
    for attempt in range(6):
        try:
            with urllib.request.urlopen(urllib.request.Request(url, headers=headers), timeout=60) as r:
                return json.load(r)
        except urllib.error.HTTPError as e:
            if e.code in (429, 500, 502, 503, 504) and attempt < 5:
                time.sleep(int(e.headers.get("Retry-After") or 2**attempt))
                continue
            raise SystemExit(f"Alpaca {e.code} for {params.get('symbols')}: {e.read()[:300]!r}")
        except (urllib.error.URLError, TimeoutError):
            if attempt < 5:
                time.sleep(2**attempt)
                continue
            raise
    raise SystemExit("unreachable")


def fetch(symbols, timeframe, start, adjustment):
    """All bars for the symbols, paged, as {SYM: [raw bars]}."""
    out = {s: [] for s in symbols}
    token = None
    while True:
        params = {
            "symbols": ",".join(symbols),
            "timeframe": timeframe,
            "start": f"{start}T00:00:00Z",
            "adjustment": adjustment,
            "feed": "sip",
            "limit": 10000,
            "sort": "asc",
        }
        if token:
            params["page_token"] = token
        body = get(params)
        for sym, bars in (body.get("bars") or {}).items():
            out.setdefault(sym, []).extend(bars or [])
        token = body.get("next_page_token")
        if not token:
            return out


INDEX_PAGES = {
    "sp500": ("large", "https://en.wikipedia.org/wiki/List_of_S%26P_500_companies"),
    "sp400": ("mid", "https://en.wikipedia.org/wiki/List_of_S%26P_400_companies"),
    "sp600": ("small", "https://en.wikipedia.org/wiki/List_of_S%26P_600_companies"),
}


def index_members(name):
    """Tickers in the first column of the page's constituents table."""
    from html.parser import HTMLParser

    url = INDEX_PAGES[name][1]
    req = urllib.request.Request(url, headers={"User-Agent": "desk-lab-bars-fetch/1.0"})
    html = urllib.request.urlopen(req, timeout=60).read().decode("utf-8", "replace")

    class P(HTMLParser):
        def __init__(self):
            super().__init__()
            self.depth = 0  # >0 while inside the constituents table
            self.cell = 0
            self.in_td = False
            self.text = ""
            self.out = []

        def handle_starttag(self, tag, attrs):
            a = dict(attrs)
            if tag == "table" and (a.get("id") == "constituents" or (self.depth == 0 and not self.out and "wikitable" in (a.get("class") or ""))):
                self.depth = 1
            elif tag == "table" and self.depth:
                self.depth += 1
            elif self.depth == 1 and tag == "tr":
                self.cell = 0
            elif self.depth == 1 and tag == "td":
                self.cell += 1
                self.in_td = self.cell == 1
                self.text = ""

        def handle_endtag(self, tag):
            if tag == "table" and self.depth:
                self.depth -= 1
            elif tag == "td" and self.in_td:
                self.in_td = False
                t = self.text.strip()
                if t and len(t) <= 6:
                    self.out.append(t)

        def handle_data(self, data):
            if self.in_td:
                self.text += data

    p = P()
    p.feed(html)
    return p.out


def ny(t):
    return datetime.fromisoformat(t.replace("Z", "+00:00")).astimezone(NY)


def write(path, rows):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w") as f:
        json.dump(rows, f, separators=(",", ":"))


def main(out, request_path):
    req = json.load(open(request_path))
    summary = {"daily": {}, "minute": {}}
    daily = req.get("daily")
    if daily:
        syms = list(daily["symbols"])
        tiers = {}
        for name in daily.get("indexes", []):
            members = index_members(name)
            print(f"{name}: {len(members)} members", flush=True)
            if len(members) < 100:
                raise SystemExit(f"{name}: only {len(members)} members read; the page layout may have changed")
            for m in members:
                tiers.setdefault(m, INDEX_PAGES[name][0])
        syms += [m for m in tiers if m not in syms]
        if tiers:
            write(os.path.join(out, "universe.json"), tiers)
        for i in range(0, len(syms), 20):
            for sym, raw in fetch(syms[i : i + 20], "1Day", daily["from"], "all").items():
                by = {}
                for b in raw:
                    d = ny(b["t"]).strftime("%Y-%m-%d")
                    by[d] = {"date": d, "open": b["o"], "high": b["h"], "low": b["l"], "close": b["c"], "volume": b["v"]}
                rows = [by[k] for k in sorted(by)]
                write(os.path.join(out, "daily", f"{sym}.json"), rows)
                summary["daily"][sym] = [len(rows), rows[0]["date"] if rows else None, rows[-1]["date"] if rows else None]
                print(f"daily {sym}: {len(rows)} bars", flush=True)
    minute = req.get("minute")
    if minute:
        for sym in minute["symbols"]:
            raw = fetch([sym], "1Min", minute["from"], "split").get(sym, [])
            days = {}
            for b in raw:
                local = ny(b["t"])
                if not (4 <= local.hour < 16):
                    continue
                days.setdefault(local.strftime("%Y-%m-%d"), []).append(
                    {"t": b["t"], "open": b["o"], "high": b["h"], "low": b["l"], "close": b["c"], "volume": b["v"]}
                )
            for d, rows in days.items():
                write(os.path.join(out, "minute", sym, f"{d}.json"), sorted(rows, key=lambda r: r["t"]))
            summary["minute"][sym] = [len(days), min(days) if days else None, max(days) if days else None]
            print(f"minute {sym}: {len(days)} days", flush=True)
    write(os.path.join(out, "summary.json"), summary)


if __name__ == "__main__":
    main(sys.argv[1], sys.argv[2])
