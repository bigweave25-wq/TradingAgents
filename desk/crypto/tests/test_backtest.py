"""Part 5: fills, costs and holding times, checked by hand."""

import numpy as np
import pandas as pd
import pytest
from conftest import START, made_up
from crypto import backtest, strategies
from crypto.store import HOUR, Store


def simple(opens, closes, real=None):
    n = len(opens)
    return pd.DataFrame(
        {"open": opens, "high": np.maximum(opens, closes), "low": np.minimum(opens, closes), "close": closes, "volume": 1.0, "real": real or [True] * n},
        index=pd.Index(START + np.arange(n) * HOUR, name="ts"),
    ).astype({"open": float, "close": float})


def want(bars, hours):
    return pd.Series([i in hours for i in range(len(bars))], index=bars.index)


def test_buys_at_the_next_open_and_pays_both_ways():
    b = simple([100, 110, 120, 130], [105, 115, 125, 135])
    r = backtest.run(b, want(b, {0, 1}), fee=0.01, slip=0.001)
    t = r.trades.iloc[0]
    assert (t["entry"], t["exit"]) == (110, 130)
    paid, got = 110 * 1.001 * 1.01, 130 * 0.999 * 0.99
    assert t["net"] == pytest.approx(got / paid - 1)
    assert r.hourly.prod() - 1 == pytest.approx(t["net"])


def test_a_flat_price_loses_exactly_the_costs():
    b = simple([100] * 6, [100] * 6)
    r = backtest.run(b, want(b, {0, 1}), fee=0.008, slip=0.0005)
    assert r.trades["gross"].iloc[0] == 0
    assert r.trades["net"].iloc[0] == pytest.approx(-0.0168, abs=2e-4)


def test_an_hour_without_trades_delays_the_fill():
    b = simple([100, 100, 150, 160, 170], [100, 100, 150, 160, 170], [True, False, False, True, True])
    r = backtest.run(b, want(b, {0, 1, 2}), fee=0, slip=0)
    assert r.trades["entry_ts"].tolist() == [START + 3 * HOUR] and r.trades["entry"].tolist() == [160]


def test_a_trade_still_open_is_closed_at_the_last_price_and_marked():
    b = simple([100, 100, 100], [100, 100, 120])
    r = backtest.run(b, want(b, {0, 1, 2}), fee=0.01, slip=0)
    assert r.trades["open_at_end"].tolist() == [True]
    assert r.trades["net"].iloc[0] == pytest.approx(1.2 * 0.99 / 1.01 - 1)
    assert r.hourly.prod() - 1 == pytest.approx(r.trades["net"].iloc[0])


def test_the_account_curve_and_the_trades_always_agree():
    s = Store()
    s.save_bars("a", "BTC/USD", made_up(24 * 500, 4, gaps=10))
    b = s.bars("BTC/USD")
    for idea in strategies.IDEAS:
        if idea.id == "H4":
            continue
        r = backtest.run(b, idea.rule(b, idea.params), 0.008, 0.0005)
        assert len(r.trades) > 3, idea.id
        assert r.hourly.prod() == pytest.approx((1 + r.trades["net"]).prod()), idea.id


def test_the_attached_snippet_and_the_desk_make_the_same_trades_when_signals_do_not_overlap():
    s = Store()
    s.save_bars("a", "BTC/USD", made_up(24 * 400, 9, wobble=0.006))
    b = s.bars("BTC/USD")
    signal = b["close"].pct_change() < -0.02
    future = b["open"].shift(-5) / b["open"].shift(-1) - 1
    where = np.flatnonzero(signal.to_numpy())
    alone = [i for k, i in enumerate(where) if (k == 0 or i - where[k - 1] > 5) and i + 5 < len(b)]
    r = backtest.run(b, strategies.BY_ID["S0"].rule(b, {"dropPct": 2, "hold": 4}), 0, 0)
    ours = dict(zip(r.trades["entry_ts"], r.trades["gross"], strict=True))
    assert len(alone) > 5
    for i in alone:
        assert ours[b.index[i] + HOUR] == pytest.approx(future.iloc[i])


def test_the_worst_fall_counts_a_loss_from_the_start():
    assert backtest.stats(pd.Series([-0.1, 0.05]))["maxDrawdownPct"] == -10.0
