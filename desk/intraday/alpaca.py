"""Alpaca market data, read only: GET requests to data.alpaca.markets and nothing else.

The keys come from the environment (ALPACA_API_KEY_ID, ALPACA_API_SECRET_KEY) and are only ever put in
request headers: they are never printed, logged or put in an error message. Errors carry the HTTP status
and nothing from the response body.
"""

from __future__ import annotations

import json
import os
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import date, datetime
from typing import Callable
from zoneinfo import ZoneInfo

HOST = "data.alpaca.markets"
BASE = f"https://{HOST}/v2/stocks/bars"
NY = ZoneInfo("America/New_York")


class DataError(Exception):
    """A data request that failed. The message never holds a key or a response body."""


def session_window(day: str) -> tuple[str, str]:
    """The regular session 09:30 to 16:00 New York time of `day` (YYYY-MM-DD), as UTC timestamps."""
    d = date.fromisoformat(day)
    a = datetime(d.year, d.month, d.day, 9, 30, tzinfo=NY).astimezone(ZoneInfo("UTC"))
    b = datetime(d.year, d.month, d.day, 16, 0, tzinfo=NY).astimezone(ZoneInfo("UTC"))
    return a.strftime("%Y-%m-%dT%H:%M:%SZ"), b.strftime("%Y-%m-%dT%H:%M:%SZ")


class Client:
    def __init__(
        self,
        key_id: str,
        secret: str,
        feed: str = "sip",
        opener: Callable[..., object] | None = None,
        sleep: Callable[[float], None] = time.sleep,
        pace: float = 0.33,
    ) -> None:
        if feed not in ("sip", "iex"):
            raise ValueError("feed must be sip or iex")
        self._headers = {"APCA-API-KEY-ID": key_id, "APCA-API-SECRET-KEY": secret, "accept": "application/json"}
        self.feed = feed
        self._open = opener or urllib.request.urlopen
        self._sleep = sleep
        self._pace = pace  # the free plan allows 200 calls a minute
        self.requests = 0
        self.fell_back = False

    @classmethod
    def from_env(cls, feed: str = "sip", **kw) -> "Client":
        key, secret = os.environ.get("ALPACA_API_KEY_ID", ""), os.environ.get("ALPACA_API_SECRET_KEY", "")
        if not key or not secret:
            raise DataError("ALPACA_API_KEY_ID and ALPACA_API_SECRET_KEY must both be set")
        return cls(key, secret, feed, **kw)

    def _get(self, params: dict[str, str]) -> dict:
        url = BASE + "?" + urllib.parse.urlencode(params)
        if urllib.parse.urlparse(url).hostname != HOST:  # belt and braces: one host only
            raise DataError("refusing a request to another host")
        last = 0
        for attempt in range(6):
            self._sleep(self._pace)
            self.requests += 1
            req = urllib.request.Request(url, headers=self._headers, method="GET")
            try:
                with self._open(req, timeout=60) as res:  # type: ignore[call-arg]
                    return json.loads(res.read().decode("utf-8"))
            except urllib.error.HTTPError as e:
                last = e.code
                if e.code in (401, 403, 422) and self.feed == "sip" and not self.fell_back:
                    # The plan may refuse the consolidated feed: use IEX for the rest of the run.
                    self.feed, self.fell_back = "iex", True
                    params = {**params, "feed": "iex"}
                    url = BASE + "?" + urllib.parse.urlencode(params)
                    continue
                if e.code in (429, 500, 502, 503, 504):
                    self._sleep(min(60.0, 2.0 ** (attempt + 1)))
                    continue
                raise DataError(f"HTTP {e.code} from the market data host") from None
            except (urllib.error.URLError, TimeoutError, OSError, json.JSONDecodeError):
                self._sleep(min(30.0, 2.0 ** (attempt + 1)))
                last = -1
        raise DataError(f"market data request failed after retries (last status {last})")

    def bars(self, symbols: list[str], timeframe: str, start: str, end: str) -> dict[str, list[dict]]:
        """Split-adjusted bars for the symbols between two timestamps, every page. {symbol: [bar, ...]}."""
        out: dict[str, list[dict]] = {}
        token = ""
        while True:
            p = {
                "symbols": ",".join(symbols),
                "timeframe": timeframe,
                "start": start,
                "end": end,
                "limit": "10000",
                "adjustment": "split",
                "feed": self.feed,
                "sort": "asc",
            }
            if token:
                p["page_token"] = token
            data = self._get(p)
            for sym, rows in (data.get("bars") or {}).items():
                out.setdefault(sym, []).extend(rows or [])
            token = data.get("next_page_token") or ""
            if not token:
                return out
