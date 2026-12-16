"""The statistics behind the gates, on small made-up records where the right answer is known."""
from types import SimpleNamespace

import numpy as np

from quant.evaluate import bootstrap_years, day_rank, paired, random_picks


def _lab(T, per_month=21, N=1):
    return SimpleNamespace(T=T, N=N, month=np.arange(T) // per_month)


def _trades(t, net, hold=1):
    t = np.asarray(t, np.int64)
    return dict(t=t, j=np.zeros(len(t), np.int64), net=np.asarray(net, float), ex=t + hold)


def test_paired_compares_total_r_so_fewer_trades_do_not_win():
    """Top 2 out of the same top 3: when the ranking has skill, the average per trade is higher, but the
    third pick still earns money, so the desk earns less in all. It must not pass as better."""
    rng = np.random.default_rng(1)
    T = 21 * 60
    days = np.repeat(np.arange(T), 3)
    rank = np.tile([0, 1, 2], T)
    net = np.array([0.6, 0.4, 0.2])[rank] + rng.standard_normal(len(days))
    top3 = _trades(days, net)
    keep = rank < 2
    top2 = _trades(days[keep], net[keep])
    assert top2["net"].mean() > top3["net"].mean()  # the higher average per trade...
    pr = paired(_lab(T), top2, top3, 0, T)
    assert pr["mean"] < 0 and pr["t"] < -2  # ...earns less a month, and is judged so
    assert pr["months"] == 60 and np.isclose(pr["total"], top2["net"].sum() - top3["net"].sum())


def test_bootstrap_keeps_bad_regimes_together():
    """A record that alternates a good year (+6R a month) and a bad one (-4R a month): every real 12-month
    stretch that starts in a bad year loses, so a bad year is about -48R. Twelve months drawn one at a time
    mix good and bad months and call a bad year about -16R."""
    T = 21 * 96
    month = np.arange(T) // 21
    t = np.arange(T - 1)
    net = np.where((month[t] // 12) % 2 == 0, 6.0, -4.0) / 21
    lab = _lab(T)
    b = bootstrap_years(lab, _trades(t, net), 0, T, np.random.default_rng(0), runs=2000)
    assert b["p05_R"] < -35, b
    # the same record cut into single months, drawn independently, would understate it badly
    b1 = bootstrap_years(lab, _trades(t, net), 0, T, np.random.default_rng(0), runs=2000, block=1)
    assert b1["p05_R"] > -25 and b["p05_R"] < b1["p05_R"] - 10


def test_random_gate_is_not_fooled_by_a_tilt_that_pays_some_months_and_costs_others():
    """The picks lean towards whatever swings month to month (a factor) with only a small true edge. Each
    trade against the same-day, same-tier candidate average, judged month by month, says: could be luck."""
    rng = np.random.default_rng(3)
    T, N = 21 * 60, 50
    month = np.arange(T) // 21
    f = rng.standard_normal(month.max() + 1)  # the factor's monthly swing
    net = rng.standard_normal((T, N)) * 0.5
    tilt = np.arange(N) < 10  # the picks always come from these 10 stocks
    net[:, tilt] += 0.05 + f[month][:, None]
    tt, jj = np.nonzero(np.ones((T, N), bool))
    lab = SimpleNamespace(T=T, N=N, month=month, t=tt, j=jj, base_row=np.ones(len(tt), bool),
                          tier=np.zeros(N, np.int64), out={"x": dict(y=net[tt, jj].astype(np.float32))})
    days = np.arange(T)
    pick_j = rng.integers(0, 10, T)
    tr = dict(t=days, j=pick_j, net=net[days, pick_j], ex=days + 1)
    r = random_picks(lab, "x", tr)
    assert r["share_random_as_good"] > 0.05 and r["months"] == 60
    # a real edge, the same every month, does pass (a bigger one, without the swing)
    net2 = net.copy()
    net2[:, tilt] += 0.1 - f[month][:, None]
    lab.out["x"]["y"] = net2[tt, jj].astype(np.float32)
    tr2 = dict(tr, net=net2[days, pick_j])
    assert random_picks(lab, "x", tr2)["share_random_as_good"] < 0.01


def test_day_rank():
    t = np.array([0, 0, 0, 1, 2, 2])
    p = np.array([5.0, 1.0, 3.0, -2.0, np.nan, 7.0])
    r = day_rank(t, p)
    assert list(r[:4]) == [1.0, 0.0, 0.5, 1.0] and np.isnan(r[4]) and r[5] == 1.0
    assert np.array_equal(day_rank(t, p + 100), r, equal_nan=True)  # a shift in the scores changes nothing
