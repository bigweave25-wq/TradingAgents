"""No lookahead: every feature in the library, computed on day t, must not change when bars after t change."""
import numpy as np

from quant import library
from quant.data import Panel
from quant.features import Indicators
from quant.lab import Lab


def _panel(seed=1, n=12, T=700):
    rng = np.random.default_rng(seed)
    start = np.datetime64("2018-01-02", "D")
    dates = np.arange(start, start + np.timedelta64(3 * T, "D"), dtype="datetime64[D]")
    dates = dates[np.is_busday(dates)][:T]
    c = 50 * np.exp(np.cumsum(0.015 * rng.standard_normal((T, n)), 0))
    o = c * np.exp(0.005 * rng.standard_normal((T, n)))
    h = np.maximum(o, c) * 1.01
    lo = np.minimum(o, c) * 0.99
    v = rng.uniform(1e6, 3e6, (T, n)).round()
    syms = ["SPY"] + [f"X{i}" for i in range(n - 1)]
    tier = np.array([3] + [i % 3 for i in range(n - 1)])
    return Panel(dates, syms, tier, o, h, lo, c, v)


def _alter(p: Panel, t: int, seed=9) -> Panel:
    rng = np.random.default_rng(seed)
    q = p.upto(p.dates[-1])
    k = slice(t + 1, None)
    shape = q.close[k].shape
    f = np.exp(0.2 * rng.standard_normal(shape))
    for a in ("open", "high", "low", "close"):
        getattr(q, a)[k] *= f
    q.high[k] *= 1.05
    q.volume[k] *= rng.uniform(0.1, 10, shape)
    q.close[t + 5, 3] = np.nan  # a missing bar later on
    return q


def test_every_feature_ignores_the_future():
    p = _panel()
    t = 520
    q = _alter(p, t)
    a, b = Indicators(p), Indicators(q)
    bad, moved = [], 0
    for name, f in library.REGISTRY.items():
        fa, fb = f.compute(a), f.compute(b)
        moved += not np.allclose(np.nan_to_num(fa[t + 1:]), np.nan_to_num(fb[t + 1:]))
        x, y = fa[: t + 1], fb[: t + 1]
        if not np.array_equal(np.isnan(x), np.isnan(y)) or not np.allclose(np.nan_to_num(x), np.nan_to_num(y), rtol=1e-5, atol=1e-6):
            bad.append(name)
    assert not bad, f"features that look ahead: {bad}"
    assert moved >= 0.8 * len(library.REGISTRY)  # the change after t really reached the features
    assert len(library.REGISTRY) >= 44 + 8


def test_candidate_rows_and_liquidity_ignore_the_future():
    p = _panel()
    t = 520
    q = _alter(p, t)
    A, B = Indicators(p), Indicators(q)
    assert np.array_equal(library.any_signal(A)[: t + 1], library.any_signal(B)[: t + 1])
    assert np.array_equal(A.liquid[: t + 1], B.liquid[: t + 1])


def test_truncated_panel_scores_the_same(bars):
    """Scoring a past day from the full panel equals scoring it from the panel cut at that day."""
    from quant.data import load_panel

    p = load_panel(bars[0])
    d = p.T - 200
    feats = ["rsi2", "d50", "mom", "clv10", "rs_spy_6m", "planted"]
    full = Lab(p, None, feature_names=feats, exits=(), train=False, log=lambda *a: None)
    cut = Lab(p.upto(p.dates[d]), None, feature_names=feats, exits=(), train=False, log=lambda *a: None)
    s1, s2 = full.day_slice(d, d + 1), cut.day_slice(d, d + 1)
    assert s1.stop - s1.start == s2.stop - s2.start > 0
    for f in feats:
        np.testing.assert_allclose(full.raw[f][s1], cut.raw[f][s2], rtol=1e-6, equal_nan=True)


def test_library_statuses_and_one_function_add():
    seeds = library.research_features()
    assert len(seeds) == 44
    new = [n for n, f in library.REGISTRY.items() if f.default == "candidate" and n not in ("planted", "noise")]
    assert len(new) >= 8

    @library.feature("tmp_feature", basis="test")
    def tmp_feature(ind):
        return ind.C / ind.sma(20) - 1

    try:
        assert library.REGISTRY["tmp_feature"].default == "candidate"
    finally:
        library.unregister("tmp_feature")
