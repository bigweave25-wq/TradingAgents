"""Made-up prices only: no network, no keys, no market data."""

import json
import urllib.error
from pathlib import Path

import numpy as np
import pandas as pd
import pytest

from research import rotation as ro

MONTHS = pd.period_range("2003-11", "2026-11", freq="M")


def series(growth, gap=0.0, months=MONTHS, div=0.0):
    """Raw monthly rows for a fund that grows by `growth` (a number or one per month), opening `gap` away."""
    g = np.broadcast_to(np.asarray(growth, dtype=float), len(months))
    close = 100 * np.cumprod(1 + g)
    prev = np.concatenate([[100.0], close[:-1]])
    paid = div * prev
    adj = 100 * np.cumprod((close + paid) / prev)
    return pd.DataFrame(dict(open=prev * (1 + gap), close=close, adj=adj, div=paid), index=months)


def world(**special):
    raw = {s: series(0.001 * (i % 5)) for i, s in enumerate((*ro.SECTORS, ro.BOND, ro.SPY))}
    for s, begins in ro.BEGAN.items():
        raw[s] = series(0.002 if s == ro.GOLD else 0.0, months=MONTHS[MONTHS > begins])
    raw.update(special)
    return raw


def noisy(seed=1):
    """Every fund with its launch month, and no overnight move out of it (the one thing the service can't show)."""
    rng = np.random.default_rng(seed)
    raw = {}
    for s in (*ro.FUNDS, ro.SPY):
        months = MONTHS[MONTHS >= ro.BEGAN[s]] if s in ro.BEGAN else MONTHS
        gap = rng.normal(0, 0.005, len(months))
        if s in ro.BEGAN:
            gap[1] = 0.0
        raw[s] = series(rng.normal(0.006, 0.05, len(months)), gap, months, 0.001)
    return raw


def as_served(raw):
    """The same funds as the price service gives them: no launch month."""
    return {s: d[d.index > ro.BEGAN[s]] if s in ro.BEGAN else d for s, d in raw.items()}


def test_the_numbers_are_the_ones_locked_in_writing():
    text = (Path(ro.__file__).parent / "ROTATION.md").read_text()
    for part in ("(XLK, XLF, XLV, XLE, XLI, XLY, XLP, XLU, XLB, XLRE, XLC)",
                 "The 3 sector funds with the best 12-month", "up to 25% each",
                 "25% in each sector pick, 12.5% in bonds, 12.5% in gold", "0.10% of every buy and every sell",
                 "264 months, December 2004 to November 2026", "through December 2015, and from January 2016",
                 "with 2022 left out", "doubled to 0.20%", "luck score of 3.6 or more"):
        assert part in text, part
    assert ro.SECTORS == ("XLK", "XLF", "XLV", "XLE", "XLI", "XLY", "XLP", "XLU", "XLB", "XLRE", "XLC")
    assert (ro.BOND, ro.GOLD, ro.SPY, ro.TOP, ro.LOOKBACK) == ("IEF", "GLD", "SPY", 3, 12)
    assert (ro.SLOT, ro.BASE, ro.CAP, ro.COST, ro.PROVEN) == (0.25, 0.125, 0.25, 0.001, 3.6)
    assert (ro.FIRST, ro.LAST, ro.SECOND_HALF, ro.LEFT_OUT) == ("2004-12", "2026-11", "2016-01", 2022)
    assert len(ro.simulate(ro.build(world()))[0]) == 264


def test_picks_the_top_three_and_fills_empty_slots_with_bonds_and_gold():
    i = 30
    up = dict(XLK=series(0.03), XLF=series(0.02), XLV=series(0.01))
    flat = {s: series(-0.01) for s in ro.SECTORS if s not in up and s not in ro.BEGAN}
    t = lambda **k: ro.target(ro.build(world(**{**flat, **k})).adj, i)  # noqa: E731
    assert t(**up) == dict(XLK=0.25, XLF=0.25, XLV=0.25, IEF=0.125, GLD=0.125)
    down = dict(XLF=series(-0.001), XLV=series(-0.001))
    assert t(**{**up, **down}) == dict(XLK=0.25, IEF=0.25, GLD=0.25)  # two empty: capped, a quarter in cash
    assert t(**{**up, "XLV": series(-0.001)}) == dict(XLK=0.25, XLF=0.25, IEF=0.25, GLD=0.25)
    assert t(XLK=series(-0.01), XLF=series(-0.01), XLV=series(-0.01)) == dict(IEF=0.25, GLD=0.25)


def test_a_newer_fund_waits_for_twelve_full_months():
    rising = {s: series(0.05, months=MONTHS[MONTHS > ro.BEGAN[s]]) for s in ("XLRE", "XLC")}
    p = ro.build(world(**rising))
    at = lambda m: ro.target(p.adj, MONTHS.get_loc(pd.Period(m, "M")))  # noqa: E731
    assert "XLRE" not in at("2016-09") and "XLRE" in at("2016-10")  # first full month: November 2015
    assert "XLC" not in at("2019-05") and "XLC" in at("2019-06")  # first full month: July 2018


def test_the_month_the_service_leaves_out_changes_nothing_it_should_not():
    full = noisy(7)
    a, b = ro.build(full), ro.build(as_served(full))
    for k in ("ret", "gap", "adj"):
        pd.testing.assert_frame_equal(getattr(a, k), getattr(b, k))  # a launch month is never read
    i = MONTHS.get_loc(pd.Period("2016-10", "M"))
    d = full["XLRE"].adj
    assert b.adj["XLRE"].iloc[i] / b.adj["XLRE"].iloc[i - 12] == pytest.approx(d.iloc[12] / d.iloc[0])
    # Gold is bought at the first open of December 2004, so its first month is that open to that close.
    gold, m = full[ro.GOLD], pd.Period("2004-12", "M")
    assert (1 + b.ret[ro.GOLD][m]) / (1 + b.gap[ro.GOLD][m]) == pytest.approx(
        (gold.close[m] + gold["div"][m]) / gold.open[m])


def test_nothing_later_than_the_decision_changes_a_month():
    raw = noisy()
    whole, _ = ro.simulate(ro.build(raw))
    cut = pd.Period("2015-06", "M")
    changed = {}
    for s, d in raw.items():
        d = d.copy()
        late = d.index > cut
        steps = np.cumprod(np.full(late.sum(), 1.01))
        for k in ("open", "close", "adj", "div"):
            d.loc[late, k] = d.loc[late, k] * steps
        changed[s] = d
    other, _ = ro.simulate(ro.build(changed))
    pd.testing.assert_series_equal(whole[whole.index <= cut], other[other.index <= cut])
    assert not np.allclose(whole[whole.index > cut], other[other.index > cut])


def test_buys_at_the_open_not_at_the_close_before():
    """A fund that makes its whole month overnight, before the open, gives a new buyer nothing."""
    n = len(MONTHS)
    jump = np.zeros(n)
    i = MONTHS.get_loc(pd.Period("2004-12", "M"))
    jump[i] = 0.10
    raw = {s: series(0.0) for s in (*ro.FUNDS, ro.SPY)}
    for s, b in ro.BEGAN.items():
        raw[s] = series(0.0, months=MONTHS[MONTHS > b])
    raw["XLB"] = series(jump, gap=jump)
    x, _ = ro.simulate(ro.build(raw))
    assert x.iloc[0] == pytest.approx(1 / 1.001 - 1)  # only the cost of buying


def test_against_a_slow_second_version_written_from_the_rules():
    raw = noisy(5)
    p = ro.build(as_served(raw))
    fast, trades = ro.simulate(p)
    value, cash, old, slow, count = {}, 1.0, {}, [], []
    for m in MONTHS[MONTHS >= "2004-12"]:
        before = sum(value.values()) + cash
        score = {}
        for s in ro.SECTORS:
            a = raw[s].adj
            if m - 13 in a.index:
                score[s] = a[m - 1] / a[m - 13] - 1
        best = sorted(score, key=score.get, reverse=True)[:3]
        new = {s: 0.25 for s in best if score[s] >= 0}
        side = min(0.25, 0.125 + (3 - len(new)) * 0.125)
        new |= {"IEF": side, "GLD": side}
        opening = {}
        for s in {*value, *new}:
            d = raw[s]
            opening[s] = (d.open[m] + (d["div"][m] if s == "IEF" else 0)) / d.close[m - 1]
        value = {s: v * opening[s] for s, v in value.items()}
        total = sum(value.values()) + cash
        n = 0
        change = [s for s in {*old, *new} if m.month == 1 or not old or old.get(s) != new.get(s)]
        plan = {s: new.get(s, 0) * total - value.get(s, 0) for s in change}
        for s in [s for s in plan if plan[s] < 0]:
            cash += -plan[s] * 0.999
            value[s] = value.get(s, 0) + plan[s]
            n += 1
        need = sum(v for v in plan.values() if v > 0) * 1.001
        part = min(1, cash / need) if need else 1
        for s in [s for s in plan if plan[s] > 0]:
            cash -= plan[s] * part * 1.001
            value[s] = value.get(s, 0) + plan[s] * part
            n += 1
        value = {s: v * (raw[s].adj[m] / raw[s].adj[m - 1]) / opening[s] for s, v in value.items() if v > 1e-12}
        old = new
        slow.append((sum(value.values()) + cash) / before - 1)
        count.append(n)
    np.testing.assert_allclose(fast.to_numpy(), slow, atol=1e-10)
    assert trades.tolist() == count


def test_no_borrowing_and_costs_only_hurt():
    held, cash, n = ro.rebalance(np.array([0.5, 0.0]), 0.0, np.array([0.5, 0.25]), np.array([False, True]), 0.001)
    assert (held.tolist(), cash, n) == ([0.5, 0.0], 0.0, 0)  # nothing left to buy with
    p = ro.build(noisy(2))
    a, b, free = (ro.growth(ro.simulate(p, c)[0]) for c in (ro.COST, 2 * ro.COST, 0.0))
    assert free > a > b


def verdict(lead, wobble=0.0, crash=0.0, late_lead=None, only_2022=False, seed=3):
    idx = pd.period_range(ro.FIRST, ro.LAST, freq="M")
    spy = pd.Series(np.where(np.arange(len(idx)) % 12 == 0, -0.05, 0.012), idx)
    spy.iloc[60] = -0.45  # the drop to beat
    extra = pd.Series(np.full(len(idx), lead), idx)
    if late_lead is not None:
        extra[idx >= pd.Period(ro.SECOND_HALF, "M")] = late_lead
    if only_2022:
        extra[idx.year != 2022] = -0.003
    noise = np.random.default_rng(seed).normal(0, wobble, len(idx)) if wobble else 0.0
    mine = spy + extra + (noise - np.mean(noise))
    mine.iloc[60] += 0.15
    mine.iloc[40] -= crash
    return ro.judge(mine, mine - 0.0002, spy)


def test_the_three_endings():
    assert verdict(0.004, wobble=0.002)[0] == "PROVEN ON HISTORY"
    end, checks, score = verdict(0.004, wobble=0.025)
    assert score < ro.PROVEN and (end == "WORTH PAPER TRADING") == all(checks.values())
    # A high luck score never rescues a failed check.
    end, checks, score = verdict(0.02, wobble=0.001, crash=0.6)
    assert end == "DROPPED" and not checks["worst drop smaller than SPY's"]
    end, checks, score = verdict(0.02, late_lead=-0.001, wobble=0.001)
    assert end == "DROPPED" and not checks["ahead of SPY in both halves"] and score > ro.PROVEN
    end, checks, _ = verdict(0.05, only_2022=True)
    assert end == "DROPPED" and not checks["ahead of SPY with 2022 left out"]


def test_worth_paper_trading_is_reachable():
    ends = {verdict(0.003, wobble=0.02, seed=s)[0] for s in range(40)}
    assert "WORTH PAPER TRADING" in ends


def test_stops_rather_than_guess():
    raw = world()
    raw["XLE"] = raw["XLE"].drop(pd.Period("2010-05", "M"))
    with pytest.raises(ro.DataError, match=r"XLE: a month is missing or empty \(1 in all, the first is 2010-05\)"):
        ro.build(raw)
    for s, first in (("GLD", "2004-12"), ("XLRE", "2015-11"), ("XLC", "2018-07")):
        raw = world()
        raw[s] = raw[s].iloc[1:]  # a first full month is never made up
        with pytest.raises(ro.DataError, match=f"{s}: a month is missing or empty .*{first}"):
            ro.build(raw)
    raw = world()
    raw["XLF"].loc[pd.Period("2016-09", "M"):, ["open", "close"]] *= 0.8  # a payout the adjusted price ignores
    with pytest.raises(ro.DataError, match="XLF: adjusted and raw prices disagree"):
        ro.build(raw)
    raw = world()
    raw["XLK"].loc[pd.Period("2025-12", "M"):, ["open", "close"]] /= 2  # a split on the month's first day
    with pytest.raises(ro.DataError, match="XLK: a month opens too far"):
        ro.build(raw)
    raw = world()
    d = raw["XLK"]
    d.loc[pd.Period("2025-12", "M"), "close"] /= 2  # a split later in the month
    d.loc[pd.Period("2026-01", "M"):, ["open", "close"]] /= 2
    np.testing.assert_allclose(ro.build(raw).ret["XLK"].iloc[1:], ro.build(world()).ret["XLK"].iloc[1:])


def test_reads_the_service_and_never_shows_the_key():
    row = {"1. open": "10", "4. close": "11", "5. adjusted close": "10.5", "7. dividend amount": "0.1"}
    d = ro.parse_monthly(json.dumps({"Monthly Adjusted Time Series": {"2020-02-28": row, "2020-01-31": row}}), "XLK")
    assert [str(m) for m in d.index] == ["2020-01", "2020-02"] and d.adj.iloc[0] == 10.5
    with pytest.raises(ro.DataError) as e:
        ro.parse_monthly('{"Information": "key SECRETKEY is over its limit"}', "XLK")
    assert "SECRETKEY" not in str(e.value)

    def broken(req, timeout):
        assert req.host == ro.HOST and req.get_method() == "GET"
        raise urllib.error.URLError("https://x?apikey=SECRETKEY")

    with pytest.raises(ro.DataError) as e:
        ro.fetch("XLK", "SECRETKEY", opener=broken, sleep=lambda s: None)
    assert "SECRETKEY" not in str(e.value) and e.value.__context__ is None


def test_the_report_holds_aggregates_only():
    text = "\n".join(ro.analyze(ro.build(noisy())))
    assert "VERDICT: " in text and "luck score" in text
    assert not any(s in text for s in ro.SECTORS)


def test_the_task_needs_its_key(monkeypatch):
    monkeypatch.delenv("ALPHAVANTAGE_API_KEY", raising=False)
    with pytest.raises(SystemExit, match="ALPHAVANTAGE_API_KEY"):
        ro.run()
