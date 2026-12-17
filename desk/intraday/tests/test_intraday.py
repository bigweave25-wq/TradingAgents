"""Synthetic data only: no network, no keys, no market data."""

import io
import json
import urllib.error
from datetime import datetime, timedelta, timezone

import numpy as np
import pytest

from intraday import report, run
from intraday.alpaca import Client, DataError, session_window
from intraday.strategies import CONFIGS, Costs, Day, _simulate, gap_pullback, make_day, momo, orb, run_config

NOCOST = Costs(slip=0.0, comm=0.0)


def day_from(path: list[float], spread: float = 0.2, vol: float = 1000.0) -> Day:
    """A 390-minute day: close follows `path`, each bar opens at the previous close."""
    n = 390
    c = np.array(path, dtype=float)
    assert len(c) == n
    o = np.concatenate([[c[0]], c[:-1]])
    return Day(np.arange(n), o, np.maximum(o, c) + spread, np.minimum(o, c) - spread, c, np.full(n, vol))


def ramp(start: float, pieces: list[tuple[int, float]]) -> list[float]:
    out, px = [], start
    for length, end in pieces:
        out += list(np.linspace(px, end, length, endpoint=False))
        px = end
    return out[:390] + [px] * (390 - len(out))


def test_simulate_stop_target_gap_and_close():
    d = day_from([100.0] * 390)
    d.l[5] = 98.9
    r = _simulate(d, 2, 99.0, 102.0, NOCOST)
    assert r and r["exit"] == "stop" and r["R"] == pytest.approx(-1.0, abs=1e-6)
    d = day_from([100.0] * 390)
    d.h[7] = 102.5
    r = _simulate(d, 2, 99.0, 102.0, NOCOST)
    assert r and r["exit"] == "target" and r["R"] == pytest.approx(2.0, abs=1e-6)
    d = day_from([100.0] * 390)
    d.l[4], d.h[4] = 98.0, 103.0  # both in one minute: the stop counts first
    assert _simulate(d, 2, 99.0, 102.0, NOCOST)["exit"] == "stop"
    d = day_from([100.0] * 390)
    d.c[-1] = 101.0
    r = _simulate(d, 2, 99.0, None, NOCOST)
    assert r and r["exit"] == "close" and r["R"] == pytest.approx(1.0, abs=1e-6)
    assert _simulate(d, 2, 100.5, None, NOCOST) is None  # a stop at or above the entry is no trade


def test_costs_lower_the_result():
    d = day_from([100.0] * 390)
    d.c[-1] = 101.0
    free = _simulate(d, 2, 99.0, None, NOCOST)["R"]
    paid = _simulate(d, 2, 99.0, None, Costs())["R"]
    assert paid < free


def test_five_minute_bars_aggregate_the_minutes():
    d = day_from(list(np.linspace(100, 110, 390)))
    b = d.frame(5)
    assert b.start[0] == 0 and b.start[1] == 5 and len(b.o) == 78
    assert b.o[0] == d.o[0] and b.c[0] == d.c[4]
    assert b.h[0] == d.h[:5].max() and b.l[0] == d.l[:5].min()
    assert b.v[0] == d.v[:5].sum()
    assert d.frame(5) is d.frame(5)  # cached


def test_orb_enters_at_the_next_open_after_a_close_above_the_range():
    path = ramp(100, [(5, 100), (20, 101.5), (365, 104)])
    d = day_from(path, spread=0.3)
    orh = d.h[:5].max()
    r = orb(d, 5, 1, "close", False, NOCOST)
    assert r is not None and r["R"] > 0 and r["exit"] == "close"
    k = int(np.flatnonzero((d.mins >= 5) & (d.c > orh))[0])
    # entry is the open of the bar after the signal bar (no look-ahead)
    entry = d.o[k + 1]
    stop = d.l[:5].min()
    assert r["R"] == pytest.approx((d.c[-1] - entry) / (entry - stop), rel=1e-6)


def test_orb_no_breakout_no_trade_and_vwap_filter_never_adds_trades():
    flat = day_from([100.0] * 390, spread=0.05)
    assert orb(flat, 5, 1, "close", False, NOCOST) is None
    down = day_from(ramp(100, [(5, 100), (385, 95)]), spread=0.05)
    assert orb(down, 5, 1, "close", False, NOCOST) is None
    up = day_from(ramp(100, [(5, 100), (20, 101.5), (365, 104)]), spread=0.3)
    with_v, without = orb(up, 5, 1, "close", True, NOCOST), orb(up, 5, 1, "close", False, NOCOST)
    assert (with_v is None) or (without is not None)


def test_momo_and_gap_pullback_run_and_stay_inside_the_day():
    up = day_from(ramp(100, [(30, 100), (30, 103), (10, 102), (320, 106)]), spread=0.1)
    for tf in (1, 5, 15, 60):
        r = momo(up, tf, NOCOST)
        assert r is None or r["exit"] in ("stop", "target", "close")
    pb = day_from(ramp(100, [(10, 103), (5, 101.5), (10, 104), (365, 107)]), spread=0.1)
    r = gap_pullback(pb, NOCOST, "close")
    assert r is None or r["exit"] in ("stop", "close")


def test_gap_ideas_need_gap_volume_and_price_band():
    d = day_from(ramp(100, [(5, 100), (20, 101.5), (365, 104)]), spread=0.3)
    cfg = dict(kind="gapgo", gmin=4, exit_mode="close")
    assert run_config(cfg, d, 6.0, True, 20.0, NOCOST) is not None
    assert run_config(cfg, d, 3.0, True, 20.0, NOCOST) is None  # gap too small
    assert run_config(cfg, d, 6.0, False, 20.0, NOCOST) is None  # no unusual volume
    assert run_config(cfg, d, 6.0, True, 400.0, NOCOST) is None  # price outside the band


def test_every_config_runs_on_a_day():
    d = day_from(ramp(100, [(5, 100), (20, 101.5), (365, 104)]), spread=0.3)
    for cid, cfg in CONFIGS:
        run_config(cfg, d, 12.0, True, 20.0, Costs())
    assert len({c for c, _ in CONFIGS}) == len(CONFIGS)


def test_make_day_needs_enough_bars():
    assert make_day([], lambda t: 0) is None
    rows = [dict(t=str(i), o=10.0, h=10.1, l=9.9, c=10.0, v=100) for i in range(40)]
    assert make_day(rows, lambda t: int(t)) is not None


# ---- the Alpaca client -------------------------------------------------------------------------------


class Resp(io.BytesIO):
    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False


def http_error(code):
    return urllib.error.HTTPError("https://data.alpaca.markets/x", code, "secret body", {}, io.BytesIO(b"SECRETKEY"))


def test_client_pages_sends_get_only_to_the_data_host_and_keeps_keys_out_of_errors():
    seen = []

    def opener(req, timeout=0):
        seen.append(req)
        if "page_token" not in req.full_url:
            return Resp(json.dumps({"bars": {"AAA": [{"t": "1"}]}, "next_page_token": "p2"}).encode())
        return Resp(json.dumps({"bars": {"AAA": [{"t": "2"}], "BBB": [{"t": "3"}]}, "next_page_token": None}).encode())

    c = Client("KEYID123", "SECRET456", "sip", opener=opener, sleep=lambda s: None)
    out = c.bars(["AAA", "BBB"], "1Min", "2024-01-02T14:30:00Z", "2024-01-02T21:00:00Z")
    assert [r["t"] for r in out["AAA"]] == ["1", "2"] and len(out["BBB"]) == 1
    assert all(r.get_method() == "GET" and r.full_url.startswith("https://data.alpaca.markets/v2/stocks/bars?") for r in seen)
    assert all("KEYID123" not in r.full_url and "SECRET456" not in r.full_url for r in seen)

    def failing(req, timeout=0):
        raise http_error(400)

    bad = Client("KEYID123", "SECRET456", opener=failing, sleep=lambda s: None)
    with pytest.raises(DataError) as e:
        bad.bars(["AAA"], "1Min", "a", "b")
    assert "KEYID123" not in str(e.value) and "SECRET456" not in str(e.value) and "SECRETKEY" not in str(e.value)


def test_client_falls_back_to_iex_when_sip_is_refused_and_retries_rate_limits():
    calls = []

    def opener(req, timeout=0):
        calls.append(req.full_url)
        if "feed=sip" in req.full_url:
            raise http_error(403)
        if len([u for u in calls if "feed=iex" in u]) == 1:
            raise http_error(429)
        return Resp(json.dumps({"bars": {"AAA": []}}).encode())

    c = Client("k", "s", "sip", opener=opener, sleep=lambda s: None)
    c.bars(["AAA"], "1Day", "a", "b")
    assert c.feed == "iex" and c.fell_back


def test_from_env_needs_both_keys(monkeypatch):
    monkeypatch.delenv("ALPACA_API_KEY_ID", raising=False)
    monkeypatch.delenv("ALPACA_API_SECRET_KEY", raising=False)
    with pytest.raises(DataError):
        Client.from_env()


def test_session_window_follows_daylight_saving():
    assert session_window("2024-01-02") == ("2024-01-02T14:30:00Z", "2024-01-02T21:00:00Z")
    assert session_window("2024-07-02") == ("2024-07-02T13:30:00Z", "2024-07-02T20:00:00Z")


# ---- the report -------------------------------------------------------------------------------------


def fake_trades(n=400, seed=1):
    rng = np.random.default_rng(seed)
    rows = []
    for i in range(n):
        for cid in ("orb|or5|tf1|close|vwap0", "orb|or5|tf1|close|vwap1", "gapgo|gap4|close", "momo|tf5", "control|open5-to-close"):
            rows.append((cid, 738000 + i, 24000 + i // 20, float(rng.normal(0.02, 1)), float(rng.normal(0, 3)), bool(i % 3 == 0), bool(i % 2), 0))
    return rows


def test_report_is_aggregates_only_and_complete():
    text = report.render(report.trades_frame(fake_trades()), 738200, "HEADER", "2025-07-01")
    for part in ("HEADER", "ALL IDEAS", "BEST TIME FRAME", "VWAP SIDE", "FILTERS ON EACH PICKED SETTING", "CONTROL", "OPENING-RANGE BREAKOUT BY BAR SIZE"):
        assert part in text
    assert "symbol" not in report.COLS and "sym" not in report.COLS
    assert "APCA" not in text


def test_report_handles_no_trades():
    assert "No trades" in report.render(report.trades_frame([]), 1, "H", "x")


def test_bootstrap_is_deterministic():
    df = report.trades_frame(fake_trades(200))
    g = df[df.cfg == "momo|tf5"]
    assert report.month_boot_ci(g, "R") == report.month_boot_ci(g, "R")


# ---- the whole run on made-up bars -----------------------------------------------------------------------


class FakeClient:
    feed = "sip"
    fell_back = False

    def bars(self, symbols, timeframe, start, end):
        if timeframe == "1Day":
            out = {}
            base = datetime(2023, 6, 1, tzinfo=timezone.utc)
            for s in symbols:
                rows, px = [], 20.0
                for i in range(260):
                    gap = 1.06 if i in (150, 200) else 1.0
                    o = px * gap
                    c = o * 1.002
                    rows.append(dict(t=(base + timedelta(days=i)).strftime("%Y-%m-%dT05:00:00Z"), o=o, h=c, l=o, c=c, v=1_000_000))
                    px = c
                out[s] = rows
            return out
        t0 = datetime.strptime(start, "%Y-%m-%dT%H:%M:%SZ")
        out = {}
        for s in symbols:
            path = ramp(21, [(5, 21), (20, 22), (365, 24)])
            rows = []
            for i, c in enumerate(path):
                o = path[i - 1] if i else path[0]
                rows.append(dict(t=(t0 + timedelta(minutes=i)).strftime("%Y-%m-%dT%H:%M:%SZ"), o=o, h=max(o, c) + 0.02, l=min(o, c) - 0.02, c=c, v=50_000))
            out[s] = rows
        return out


def test_main_runs_end_to_end_on_made_up_bars(monkeypatch):
    monkeypatch.setenv("INTRADAY_START", "2023-10-20")
    monkeypatch.setenv("INTRADAY_END", "2024-02-20")
    monkeypatch.setenv("INTRADAY_SPLIT", "2024-01-10")
    text = run.main(FakeClient(), ["AAA", "BBB", "CCC"])
    assert "INTRADAY RESEARCH" in text and "days evaluated" in text and "ALL IDEAS" in text
    for sym in ("AAA", "BBB", "CCC"):
        assert sym not in text


def test_settings_are_checked(monkeypatch):
    monkeypatch.setenv("INTRADAY_START", "yesterday; rm -rf /")
    with pytest.raises(SystemExit):
        run.main(FakeClient(), ["AAA"])
    monkeypatch.setenv("INTRADAY_START", "2024-01-01")
    monkeypatch.setenv("INTRADAY_MIN_GAP", "abc")
    with pytest.raises(SystemExit):
        run.main(FakeClient(), ["AAA"])
