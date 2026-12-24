"""Part 1: public prices and funding rates, through CCXT.

Two promises, both tested: this client can only read public data, and an hour is stored only once it has
finished.
"""

import time

import ccxt
import pandas as pd

from .store import HOUR, Store

# The only exchange methods this desk may call. None needs an account, and none can trade.
ALLOWED = frozenset({"fetch_ohlcv", "fetch_funding_rate_history", "load_markets"})
SECRETS = ("apiKey", "secret", "password", "uid", "token", "privateKey", "walletAddress", "login", "twofa")
PAGE = {"coinbase": 300, "coinbaseexchange": 300, "bitstamp": 1000, "kraken": 720}
FUNDING_PAGE = {"deribit": 744, "krakenfutures": 10_000}


class PaperOnlyError(Exception):
    """Something asked for more than public data."""


class DataError(Exception):
    """A source could not be read. Callers say so; nobody fills the gap with made-up numbers."""


class PublicExchange:
    """A CCXT exchange with everything but public reads removed."""

    def __init__(self, name: str, client=None):
        if client is None and not hasattr(ccxt, name):
            raise DataError(f"{name}: not in this version of CCXT")
        self.name = name
        self._client = client or getattr(ccxt, name)({"enableRateLimit": True, "timeout": 30_000})
        for key in SECRETS:
            if getattr(self._client, key, None):
                raise PaperOnlyError(f"{name}: a {key} is set. This desk never holds exchange credentials.")
        inner = getattr(self._client, "fetch", None)
        if inner is not None:

            def get_only(url, method="GET", headers=None, body=None):
                if method != "GET":
                    raise PaperOnlyError(f"{name}: a {method} request was stopped. This desk only reads.")
                return inner(url, method, headers, body)

            self._client.fetch = get_only

    def call(self, method: str, *args, **kwargs):
        if method not in ALLOWED:
            raise PaperOnlyError(f"{method} is not on the list of public reads.")
        for attempt in range(5):
            try:
                return getattr(self._client, method)(*args, **kwargs)
            except (ccxt.RateLimitExceeded, ccxt.RequestTimeout, ccxt.ExchangeNotAvailable, ccxt.NetworkError) as e:
                # A blocked country or network is final; a busy server is worth another try.
                if "451" in str(e) or "restricted location" in str(e).lower() or attempt == 4:
                    raise DataError(f"{self.name}: {type(e).__name__}") from e
                time.sleep(2 * 2**attempt)
            except ccxt.BaseError as e:
                raise DataError(f"{self.name}: {type(e).__name__}: {str(e)[:120]}") from e


def clean(rows: list[list], now_ms: int) -> tuple[pd.DataFrame, dict]:
    """Keeps finished, sensible hours, and counts what it threw away."""
    df = pd.DataFrame(rows, columns=["ts", "open", "high", "low", "close", "volume"])
    counts = {"received": len(df)}
    df = df.dropna()
    df["ts"] = df["ts"].astype("int64")
    finished = df["ts"] + HOUR <= now_ms
    counts["unfinished"] = int((~finished).sum())
    df = df[finished]
    sane = (
        (df["ts"] % HOUR == 0)
        & (df[["open", "high", "low", "close"]] > 0).all(axis=1)
        & (df["volume"] >= 0)
        & (df["high"] >= df[["open", "close", "low"]].max(axis=1))
        & (df["low"] <= df[["open", "close", "high"]].min(axis=1))
    )
    counts["bad"] = int((~sane).sum())
    df = df[sane].drop_duplicates("ts", keep="last").sort_values("ts").reset_index(drop=True)
    counts["kept"] = len(df)
    return df, counts


def fetch_bars(ex: PublicExchange, symbol: str, since: int, now_ms: int) -> tuple[pd.DataFrame, dict]:
    """Every finished hour from `since` to now, a page at a time."""
    page = PAGE.get(ex.name, 300)
    rows, cursor = [], since
    while cursor + HOUR <= now_ms:
        got = ex.call("fetch_ohlcv", symbol, "1h", since=cursor, limit=page)
        fresh = [r for r in got if r[0] >= cursor]
        rows += fresh
        # An empty page (the coin was not listed yet, or the exchange was down) moves on one page.
        cursor = max(r[0] for r in fresh) + HOUR if fresh else cursor + page * HOUR
    return clean(rows, now_ms)


def update_bars(store: Store, config: dict, now_ms: int, log=print) -> dict:
    """Brings every symbol up to date. Kraken's public feed keeps only its last 720 hours, so a coin that can
    only be read there gets a short history, and the run says so."""
    since = int(pd.Timestamp(config["since"], tz="UTC").timestamp() * 1000)
    report, clients = {}, {}
    for symbol in config["symbols"]:
        errors = []
        for name in [config["exchange"], *config["fallbackExchanges"]]:
            try:
                ex = clients.setdefault(name, PublicExchange(name))
                last = store.last_ts(name, symbol)
                bars, counts = fetch_bars(ex, symbol, since if last is None else last + HOUR, now_ms)
                store.save_bars(name, symbol, bars)
                if store.last_ts(name, symbol) is None:
                    raise DataError(f"{name}: no hours returned")
                report[symbol] = {"exchange": name, **counts}
                break
            except DataError as e:
                errors.append(str(e))
        else:
            report[symbol] = {"error": "; ".join(errors)}
        log(f"{symbol}: {report[symbol]}")
    return report


def funding_market(name: str, symbol: str) -> str:
    base = symbol.split("/")[0]
    return {"deribit": f"{base}/USD:{base}", "krakenfutures": f"{base}/USD:USD", "okx": f"{base}/USDT:USDT"}[name]


def fetch_funding(ex: PublicExchange, symbol: str, since: int, now_ms: int) -> pd.DataFrame:
    market, rows, cursor = funding_market(ex.name, symbol), {}, since
    while cursor < now_ms:
        got = ex.call("fetch_funding_rate_history", market, since=cursor, limit=FUNDING_PAGE.get(ex.name, 100))
        fresh = {int(r["timestamp"]): r["fundingRate"] for r in got if r["timestamp"] >= cursor}
        rows |= fresh
        # An empty month (before the market opened) moves on a month.
        cursor = max(fresh) + 1 if fresh else cursor + 30 * 24 * HOUR
    out = pd.DataFrame(sorted(rows.items()), columns=["ts", "rate"]).dropna()
    return out[out["ts"] <= now_ms]


def update_funding(store: Store, config: dict, now_ms: int, log=print) -> dict:
    """Tries each public funding source and keeps all it can reach. The one with the longest history is used."""
    since = int(pd.Timestamp(config["since"], tz="UTC").timestamp() * 1000)
    report = {}
    for name in config["fundingExchanges"]:
        for symbol in config["fundingSymbols"]:
            try:
                last = store.one("SELECT max(ts) FROM funding WHERE exchange = ? AND symbol = ?", [name, symbol])[0]
                rows = fetch_funding(PublicExchange(name), symbol, since if last is None else last + 1, now_ms)
                store.save_funding(name, symbol, rows)
                span = [str(pd.Timestamp(int(t), unit="ms").date()) for t in (rows["ts"].min(), rows["ts"].max())] if len(rows) else []
                report[f"{name} {symbol}"] = {"newRows": len(rows), "span": span}
            except DataError as e:
                report[f"{name} {symbol}"] = {"error": str(e)}
            log(f"funding {name} {symbol}: {report[f'{name} {symbol}']}")
    return report


def cross_check(store: Store, config: dict, now_ms: int, weeks: int = 12) -> dict:
    """Compares stored closes with a second exchange, in one week out of every stretch of the history."""
    name, out = config["crossCheckExchange"], {}
    ex = PublicExchange(name)
    for symbol in config["symbols"]:
        ours = store.bars(symbol)
        if ours.empty:
            continue
        starts = pd.Series(range(int(ours.index[0]), int(ours.index[-1]) - 168 * HOUR, HOUR)).iloc[:: max(1, len(ours) // weeks)]
        diffs = []
        for start in starts:
            try:
                theirs, _ = clean(ex.call("fetch_ohlcv", symbol, "1h", since=int(start), limit=168), now_ms)
            except DataError as e:
                out[symbol] = {"error": str(e)}
                break
            both = theirs.set_index("ts")["close"].to_frame("b").join(ours.loc[ours["real"], "close"].rename("a"), how="inner")
            diffs.append((both["b"] / both["a"] - 1).abs() * 100)
        if diffs and sum(map(len, diffs)):
            d = pd.concat(diffs)
            out[symbol] = {
                "exchange": name,
                "hours": len(d),
                "medianDiffPct": round(float(d.median()), 4),
                "p99DiffPct": round(float(d.quantile(0.99)), 4),
                "worstDiffPct": round(float(d.max()), 3),
            }
    return out


def quality(store: Store, symbol: str) -> dict:
    b = store.bars(symbol)
    if b.empty:
        return {"hours": 0}
    day = lambda t: str(pd.Timestamp(int(t), unit="ms").date())  # noqa: E731
    run = (~b["real"]).astype(int).groupby(b["real"].cumsum()).sum()
    return {
        "exchange": store.source(symbol),
        "from": day(b.index[0]),
        "to": day(b.index[-1]),
        "hours": int(b["real"].sum()),
        "missingHours": int((~b["real"]).sum()),
        "longestGapHours": int(run.max()),
    }
