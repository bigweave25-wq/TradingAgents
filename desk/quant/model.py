"""The formula: expected net R of an idea = a weighted sum of standardized features (ridge regression),
fitted in closed form from the lab's Gram sums. Same maths as the research's model.py:
    z = (x - mean) / sd,   w = (Z'Z + lam * n * I)^-1 Z'(y - mean(y)),   score = z . w + mean(y)
with y = net R clipped to [-3, 8] so a handful of huge winners cannot steer the fit.
"""
from __future__ import annotations

import numpy as np

from .lab import Lab, prepare_column


def fit_from_sums(G: np.ndarray, Xy: np.ndarray, idx: list[int], lam: float) -> dict:
    """Ridge on the columns idx (indices into the lab's feature list) from Gram sums with an intercept
    column first."""
    n = G[0, 0]
    if n < 50:
        raise ValueError("too few training rows")
    ii = np.asarray(idx, dtype=np.int64) + 1
    sx, Sxx, sy, sxy = G[0, ii], G[np.ix_(ii, ii)], Xy[0], Xy[ii]
    mu = sx / n
    cov = Sxx / n - np.outer(mu, mu)
    sd = np.sqrt(np.clip(np.diag(cov), 0, None)) + 1e-9
    ybar = sy / n
    ZtZ = n * cov / np.outer(sd, sd)
    Zty = (sxy - n * mu * ybar) / sd
    w = np.linalg.solve(ZtZ + lam * n * np.eye(len(ii)), Zty)
    return dict(mu=mu, sd=sd, w=w, b=float(ybar), n=int(n))


def fit(lab: Lab, features: list[str], exit_name: str, lam: float, end: int) -> dict:
    G, Xy = lab.train_sums(exit_name, end)
    m = fit_from_sums(G, Xy, [lab.col[f] for f in features], lam)
    m["features"] = list(features)
    return m


def coef_full(lab: Lab, m: dict):
    """The model as one coefficient per lab column (zeros for unused ones) and an intercept, so scores
    are a single matrix-vector product over a contiguous block of rows."""
    c = np.zeros(len(lab.names))
    idx = [lab.col[f] for f in m["features"]]
    c[idx] = m["w"] / m["sd"]
    return c.astype(np.float32), float(m["b"] - np.sum(m["mu"] * m["w"] / m["sd"]))


def predict_rows(lab: Lab, m: dict, sl: slice) -> np.ndarray:
    c, c0 = coef_full(lab, m)
    return lab.A[sl] @ c + c0


def predict_stored(lab: Lab, formula: dict, sl: slice) -> np.ndarray:
    """Score rows with a stored formula (champion.json), using ITS OWN medians and clip points on the raw
    feature values, exactly as it will be used live."""
    rows = sl.stop - sl.start
    z = np.zeros(rows)
    for f, mu, sd, w in zip(formula["features"], formula["mu"], formula["sd"], formula["w"]):
        p = formula["prep"][f]
        x = prepare_column(lab.raw[f][sl], p["median"], p["lo"], p["hi"]).astype(np.float64)
        z += (x - mu) / sd * w
    return z + formula["b"]


def contributions(formula: dict, xs: dict) -> list:
    """Each feature's share of one idea's score: w * (x - mean) / sd."""
    out = []
    for f, mu, sd, w in zip(formula["features"], formula["mu"], formula["sd"], formula["w"]):
        out.append((f, float((xs[f] - mu) / sd * w)))
    return sorted(out, key=lambda r: -abs(r[1]))


def topk_per_day(t: np.ndarray, score: np.ndarray, k: int) -> np.ndarray:
    """True for the k highest scores of each day (t sorted or not). NaN scores are never picked."""
    pick = np.zeros(len(t), bool)
    ok = np.isfinite(score)
    idx = np.nonzero(ok)[0]
    if len(idx) == 0:
        return pick
    order = idx[np.lexsort((-score[idx], t[idx]))]
    ts = t[order]
    first = np.r_[True, ts[1:] != ts[:-1]]
    grp_start = np.maximum.accumulate(np.where(first, np.arange(len(ts)), 0))
    rank = np.arange(len(ts)) - grp_start
    pick[order[rank < k]] = True
    return pick
