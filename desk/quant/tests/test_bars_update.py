"""The workflow's bar updater (.github/scripts/quant-bars.py), with the download faked: no network."""
import datetime as dt
import importlib.util
import json
import os

import pytest

SCRIPT = os.path.join(os.path.dirname(__file__), "..", "..", "..", ".github", "scripts", "quant-bars.py")


@pytest.fixture
def qb():
    spec = importlib.util.spec_from_file_location("quant_bars", SCRIPT)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def days(n):
    out, d = [], dt.date.today()
    while len(out) < n:
        if d.weekday() < 5:
            out.append(d.isoformat())
        d -= dt.timedelta(days=1)
    return out[::-1]


def raw(dates, scale=1.0, base=100.0):
    return [dict(t=f"{d}T05:00:00Z", o=(base + i) * scale, h=(base + i + 1) * scale, l=(base + i - 1) * scale,
                 c=(base + i + 0.5) * scale, v=1000 + i) for i, d in enumerate(dates)]


def write(bars, sym, rows):
    os.makedirs(os.path.join(bars, "daily"), exist_ok=True)
    with open(os.path.join(bars, "daily", f"{sym}.json"), "w") as f:
        json.dump(rows, f)


def read(bars, sym):
    with open(os.path.join(bars, "daily", f"{sym}.json")) as f:
        return json.load(f)


def request(tmp_path, symbols):
    p = tmp_path / "req.json"
    p.write_text(json.dumps({"daily": {"from": "2016-01-01", "symbols": symbols}}))
    return str(p)


def test_only_new_days_are_fetched_and_adjusted_stocks_are_fetched_whole(qb, tmp_path, monkeypatch):
    all_days = days(40)
    bars = str(tmp_path / "bars")
    truth = {"SPY": raw(all_days), "AAA": raw(all_days, base=50), "BBB": raw(all_days, scale=0.5, base=80),
             "CCC": raw(all_days, base=20)}
    # Stored: SPY, AAA and BBB through day 35; BBB has since split 2:1, so its stored prices are twice today's.
    for sym in ("SPY", "AAA"):
        write(bars, sym, qb.rows_of(truth[sym][:35]))
    write(bars, "BBB", qb.rows_of(raw(all_days[:35], scale=1.0, base=80)))
    calls = []

    def fetch(symbols, timeframe, start, adjustment):
        calls.append((tuple(symbols), start))
        return {s: [b for b in truth[s] if b["t"][:10] >= start] for s in symbols if s in truth}

    monkeypatch.setattr(qb.bf, "fetch", fetch)
    monkeypatch.setattr(qb.bf, "main", lambda *a: pytest.fail("no full fetch: the stored bars are fresh"))
    qb.main(bars, request(tmp_path, ["SPY", "CCC"]))
    short_start = (dt.date.fromisoformat(all_days[34]) - dt.timedelta(days=qb.OVERLAP_DAYS)).isoformat()
    assert calls[0][1] == short_start, "the short update starts OVERLAP_DAYS before the newest stored bar"
    assert set(calls[0][0]) == {"AAA", "BBB", "CCC", "SPY"}
    whole = {s for syms, start in calls[1:] if start == "2016-01-01" for s in syms}
    assert whole == {"BBB", "CCC"}, "the split stock and the new one are fetched from the start"
    for sym in truth:
        assert read(bars, sym) == qb.rows_of(truth[sym]), sym


def test_a_full_fetch_when_there_are_no_bars_and_a_failed_full_fetch_falls_back(qb, tmp_path, monkeypatch):
    all_days = days(30)
    bars = str(tmp_path / "bars")

    def fake_main(out, _req):
        write(out, "SPY", qb.rows_of(raw(all_days)))

    monkeypatch.setattr(qb.bf, "main", fake_main)
    qb.main(bars, request(tmp_path, ["SPY"]))
    assert len(read(bars, "SPY")) == 30 and not os.path.exists(bars + ".new")

    def broken(*_a):
        raise SystemExit("index page changed")

    monkeypatch.setattr(qb.bf, "main", broken)
    monkeypatch.setattr(qb.bf, "fetch", lambda s, tf, start, adj: {"SPY": raw(all_days)})
    qb.main(bars, request(tmp_path, ["SPY"]), want_full=True)
    assert len(read(bars, "SPY")) == 30, "the stored bars are kept and updated the short way"
    with pytest.raises(SystemExit):
        qb.main(str(tmp_path / "empty"), request(tmp_path, ["SPY"]))
