"""Purge, the expanding window, the holdout, and the ridge maths."""
import numpy as np

from quant.data import load_panel
from quant.lab import CLIP_Y, Lab
from quant.model import fit_from_sums, topk_per_day


def _lab(bars):
    return Lab(load_panel(bars[0]), None, log=lambda *a: None)


def test_purge_and_expanding_window(bars):
    lab = _lab(bars)
    cal = lab.cal
    assert cal.folds and cal.folds[-1][1] <= cal.holdout[0]
    prev = 0
    for s, e in cal.folds:
        for ex in lab.exits:
            m = lab.train_mask(ex, s)
            assert m.sum() > prev or ex != lab.exits[0]  # the window only grows
            # every training trade started and ENDED before the test window
            assert (lab.t[m] < s).all() and (lab.out[ex]["ex_row"][m] < s).all()
            assert (lab.t[m] >= cal.train_start).all()
            # and the purge removed something real at the boundary (trades still open at s)
            near = (lab.t >= s - 30) & (lab.t < s) & lab.ok_row
            assert (near & ~m).any()
            # the Gram sums are exactly the sums over those rows
            G, Xy = lab.train_sums(ex, s)
            X = np.hstack([np.ones((m.sum(), 1)), lab.prepared(np.nonzero(m)[0], s).astype(np.float64)])
            y = np.clip(lab.out[ex]["y"][m].astype(np.float64), *CLIP_Y)
            np.testing.assert_allclose(G, X.T @ X, rtol=1e-6, atol=1e-3)
            np.testing.assert_allclose(Xy, X.T @ y, rtol=1e-6, atol=1e-3)
        prev = lab.train_mask(lab.exits[0], s).sum()
    # fill-in and clip points come from each fit's own training window: they move as the window grows
    b0, b1 = lab.bounds_at[cal.folds[0][0]], lab.bounds_at[cal.holdout[0]]
    assert any(b0[n] != b1[n] for n in lab.names)
    # no walk-forward training row comes from the holdout
    hs = cal.holdout[0]
    for s, _ in cal.folds:
        assert (lab.t[lab.train_mask(lab.exits[0], s)] < hs).all()


def test_ridge_matches_direct_solution():
    rng = np.random.default_rng(0)
    A = rng.standard_normal((500, 4)) * [1, 2, 3, 4] + [0, 1, 2, 3]
    y = A @ [0.5, -0.2, 0.1, 0.0] + rng.standard_normal(500)
    X = np.hstack([np.ones((500, 1)), A])
    m = fit_from_sums(X.T @ X, X.T @ y, [0, 1, 2, 3], 0.01)
    mu, sd = A.mean(0), A.std(0) + 1e-9
    Z = (A - mu) / sd
    w = np.linalg.solve(Z.T @ Z + 0.01 * 500 * np.eye(4), Z.T @ (y - y.mean()))
    np.testing.assert_allclose(m["w"], w, rtol=1e-8)


def test_topk_per_day():
    t = np.array([0, 0, 0, 1, 1, 2])
    s = np.array([1.0, 3.0, 2.0, np.nan, 5.0, 0.1])
    assert topk_per_day(t, s, 2).tolist() == [False, True, True, False, True, True]
