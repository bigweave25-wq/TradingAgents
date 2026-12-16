"""A small synthetic market for the tests, written in the desk's offline bars layout.

Random-walk stocks with a market factor, plus one PLANTED, real, lagged edge: on an "event" day a
stock's volume ends in ...007 (a marker no research feature reads) and its next 10 sessions drift up
inside the day (open to close), so a trade entered at the next open profits. A formula can only learn
this from a feature that reads the marker, and only from data up to the event day's close.
"""
from __future__ import annotations

import json
import os

import numpy as np
import pandas as pd

from quant import library

PLANT_DRIFT = 0.008
PLANT_DAYS = 10


def make_bars(path: str, n_sym: int = 30, n_days: int = 1500, seed: int = 0, plant: bool = True) -> dict:
    rng = np.random.default_rng(seed)
    dates = pd.bdate_range("2019-01-02", periods=n_days).strftime("%Y-%m-%d").tolist()
    os.makedirs(os.path.join(path, "daily"), exist_ok=True)
    m = 0.0002 + 0.009 * rng.standard_normal(n_days)
    uni, events = {}, {}

    def write(sym, o, h, lo, c, v):
        rows = [dict(date=d, open=round(float(a), 4), high=round(float(b), 4), low=round(float(x), 4),
                     close=round(float(y), 4), volume=int(z)) for d, a, b, x, y, z in zip(dates, o, h, lo, c, v)]
        with open(os.path.join(path, "daily", f"{sym}.json"), "w") as f:
            json.dump(rows, f)

    # SPY: the market.
    c = 300 * np.exp(np.cumsum(m))
    o = np.r_[c[0], c[:-1]] * np.exp(0.002 * rng.standard_normal(n_days))
    h = np.maximum(o, c) * np.exp(np.abs(0.004 * rng.standard_normal(n_days)))
    lo = np.minimum(o, c) * np.exp(-np.abs(0.004 * rng.standard_normal(n_days)))
    write("SPY", o, h, lo, c, np.full(n_days, 80_000_001))
    tiers = ["large", "mid", "small"]
    for k in range(n_sym):
        sym = f"S{k:02d}"
        uni[sym] = tiers[k % 3]
        beta = rng.uniform(0.6, 1.4)
        ev = np.zeros(n_days, bool)
        drift = np.zeros(n_days)
        if plant:
            t = 260
            while t < n_days - PLANT_DAYS - 1:
                if rng.random() < 0.03:
                    ev[t] = True
                    drift[t + 1:t + 1 + PLANT_DAYS] += PLANT_DRIFT
                    t += PLANT_DAYS + 2
                else:
                    t += 1
        overnight = 0.004 * rng.standard_normal(n_days) + 0.5 * beta * m
        # The drift is paid for on the other days, so prices do not trend up overall: only timing pays.
        intraday = 0.011 * rng.standard_normal(n_days) + 0.5 * beta * m + drift - drift.mean()
        p0 = rng.uniform(30, 150)
        lr = overnight + intraday
        c = p0 * np.exp(np.cumsum(lr))
        o = c * np.exp(-intraday)
        h = np.maximum(o, c) * np.exp(np.abs(0.006 * rng.standard_normal(n_days)))
        lo = np.minimum(o, c) * np.exp(-np.abs(0.006 * rng.standard_normal(n_days)))
        v = (rng.uniform(1e6, 3e6) * np.exp(0.3 * rng.standard_normal(n_days))).astype(np.int64)
        v = np.where(v % 1000 == 7, v + 1, v)
        v = np.where(ev, (v // 1000) * 1000 + 7, v)
        write(sym, o, h, lo, c, v)
        events[sym] = ev
    with open(os.path.join(path, "universe.json"), "w") as f:
        json.dump(uni, f)
    return dict(dates=dates, events=events)


def register_test_features():
    """Two test-only features, added the documented one-function way."""

    @library.feature("planted", basis="test: reads the synthetic event marker (volume ending in 007)")
    def planted(ind):
        return (ind.V % 1000) == 7

    @library.feature("noise", basis="test: pure noise, seeded; must never be promoted")
    def noise(ind):
        return np.random.default_rng(123).standard_normal(ind.C.shape)


def unregister_test_features():
    library.unregister("planted")
    library.unregister("noise")
