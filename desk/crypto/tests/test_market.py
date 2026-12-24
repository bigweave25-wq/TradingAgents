"""Part 1: public data only, finished hours only, nothing doubled and nothing invented."""

import ccxt
import pandas as pd
import pytest
from conftest import START, made_up
from crypto import market
from crypto.store import HOUR, Store


class FakeClient:
    """Stands in for an exchange, listing the coin late and answering a page at a time."""

    def __init__(self, rows, page=300, fail=()):
        self.rows, self.page, self.fail, self.calls = rows, page, list(fail), 0

    def fetch(self, url, method="GET", headers=None, body=None):
        return method

    def fetch_ohlcv(self, symbol, timeframe, since, limit):
        self.calls += 1
        if self.fail:
            raise self.fail.pop(0)
        return [r for r in self.rows if since <= r[0] < since + limit * HOUR][: self.page]


def rows(n, first=START):
    df = made_up(n, 1)
    df["ts"] = first + (df["ts"] - START)
    return df.values.tolist()


def test_every_page_is_read_and_the_unfinished_hour_is_left_out():
    late_listing = START + 700 * HOUR
    client = FakeClient(rows(1000, late_listing))
    now = late_listing + 999 * HOUR + HOUR // 2  # Halfway through the last hour.
    bars, counts = market.fetch_bars(market.PublicExchange("coinbase", client), "BTC/USD", START, now)
    assert len(bars) == 999 and counts["unfinished"] == 1
    assert bars["ts"].is_unique and bars["ts"].iloc[0] == late_listing


def test_impossible_hours_are_thrown_out_and_counted():
    good = [START, 10, 12, 9, 11, 5]
    bad = [[START + HOUR, 10, 9, 8, 11, 5], [START + 2 * HOUR, -1, 2, -1, 1, 5], [START + 3 * HOUR + 5, 10, 12, 9, 11, 5]]
    bars, counts = market.clean([good, *bad], START + 99 * HOUR)
    assert len(bars) == 1 and counts["bad"] == 3


def test_a_busy_exchange_is_retried_and_a_blocked_one_is_reported(monkeypatch):
    monkeypatch.setattr(market.time, "sleep", lambda s: None)
    busy = FakeClient(rows(10), fail=[ccxt.RateLimitExceeded("slow down")])
    bars, _ = market.fetch_bars(market.PublicExchange("coinbase", busy), "BTC/USD", START, START + 10 * HOUR)
    assert len(bars) == 10
    blocked = FakeClient(rows(10), fail=[ccxt.ExchangeNotAvailable("binance 451 restricted location")])
    with pytest.raises(market.DataError):
        market.fetch_bars(market.PublicExchange("binance", blocked), "BTC/USD", START, START + 10 * HOUR)
    assert blocked.calls == 1


def test_the_client_refuses_keys_writes_and_anything_off_the_list():
    client = FakeClient([])
    client.apiKey = "x"
    with pytest.raises(market.PaperOnlyError):
        market.PublicExchange("coinbase", client)
    ex = market.PublicExchange("coinbase", FakeClient([]))
    for method in ("create_order", "fetch_balance", "withdraw", "cancel_order"):
        with pytest.raises(market.PaperOnlyError):
            ex.call(method)
    assert ex._client.fetch("https://x") == "GET"
    with pytest.raises(market.PaperOnlyError):
        ex._client.fetch("https://x", "POST")


def test_the_real_ccxt_client_is_locked_too():
    ex = market.PublicExchange("coinbase")
    with pytest.raises(market.PaperOnlyError):
        ex._client.fetch("https://api.coinbase.com/x", "POST")
    assert not ex._client.apiKey


def test_saving_twice_changes_nothing_and_gaps_are_marked():
    s, df = Store(), made_up(50, 1)
    df = df.drop(index=[10, 11])
    s.save_bars("a", "BTC/USD", df)
    before = s.fingerprint()
    s.save_bars("a", "BTC/USD", df)
    assert s.fingerprint() == before
    b = s.bars("BTC/USD")
    assert len(b) == 50 and (~b["real"]).sum() == 2
    assert b["close"].iloc[10] == b["close"].iloc[9] and b["volume"].iloc[10] == 0
    assert market.quality(s, "BTC/USD")["longestGapHours"] == 2


def test_a_changed_price_changes_the_fingerprint():
    s, df = Store(), made_up(50, 1)
    s.save_bars("a", "BTC/USD", df)
    before = s.fingerprint()
    df.loc[20, "close"] *= 1.0001
    s.save_bars("a", "BTC/USD", df)
    assert s.fingerprint() != before


def test_two_exchanges_are_never_mixed():
    s = Store()
    s.save_bars("a", "BTC/USD", made_up(50, 1))
    s.save_bars("b", "BTC/USD", made_up(20, 2))
    assert s.source("BTC/USD") == "a" and len(s.bars("BTC/USD")) == 50


def test_update_falls_back_to_the_next_exchange_and_says_which(monkeypatch, config):
    data = {"coinbase": FakeClient([], fail=[ccxt.ExchangeError("no such market")] * 2), "kraken": FakeClient(rows(40))}
    monkeypatch.setattr(market, "PublicExchange", lambda n, _real=market.PublicExchange: _real(n, data[n]))
    config["symbols"], config["since"] = ["BTC/USD"], "2020-01-01"
    s = Store()
    out = market.update_bars(s, config, START + 40 * HOUR, log=lambda *_: None)
    assert out["BTC/USD"]["exchange"] == "kraken" and len(s.bars("BTC/USD")) == 40


def test_funding_counts_only_after_it_is_known():
    from crypto.strategies import with_funding

    s = Store()
    s.save_bars("a", "BTC/USD", made_up(48, 1))
    out = with_funding(s.bars("BTC/USD"), pd.DataFrame({"ts": [START + 5 * HOUR], "rate": [0.01]}))
    assert out["funding"].first_valid_index() == START + 6 * HOUR


class FakeFunding(FakeClient):
    def fetch_funding_rate_history(self, market, since, limit):
        self.calls += 1
        return [{"timestamp": t, "fundingRate": 0.0001} for t, *_ in self.rows if since <= t < since + 30 * 24 * HOUR][:limit]


def test_funding_is_read_page_by_page_from_when_the_market_opened():
    client = FakeFunding(rows(2000, START + 2000 * HOUR))
    out = market.fetch_funding(market.PublicExchange("deribit", client), "BTC/USD", START, START + 4000 * HOUR)
    assert len(out) == 2000 and out["ts"].is_unique


def test_an_exchange_ccxt_no_longer_has_is_reported_not_crashed_on():
    with pytest.raises(market.DataError):
        market.PublicExchange("no_such_exchange")
