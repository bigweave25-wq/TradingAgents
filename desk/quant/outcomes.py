"""Trade outcome of every possible entry (symbol, signal day t) for each exit style, in R after costs
(port of the research's outcomes.py).

Entry at the open of day t+1. Stop = entry - k * ATR20(t). Worst case first: on a day that touches both
the stop and the target, the stop counts. A gap through the stop fills at the open. Costs a side by tier:
10 / 15 / 25 / 5 bps (large / mid / small / ETF), plus 10 bps more at the open.

Numba does the heavy loop. Without numba the same function runs as plain Python: correct, but slow
(minutes for a few hundred symbols, far longer for the full market), and a warning says so.
"""
from __future__ import annotations

import warnings

import numpy as np

try:
    from numba import njit, prange

    HAVE_NUMBA = True
except ImportError:  # pragma: no cover - exercised only where numba is missing
    HAVE_NUMBA = False

    def njit(*a, **k):
        if a and callable(a[0]):
            return a[0]
        return lambda f: f

    prange = range

# name: (stop k ATR, target R (0 none), max hold days, trail m ATR (0 none), half off at +1R, close rule)
EXITS = {
    "day1": (1.0, 0, 1, 0, False, 0),
    "quick5": (1.5, 2, 5, 0, False, 0),
    "time5": (2.0, 0, 5, 0, False, 0),
    "fixed10": (2.0, 3, 10, 0, False, 0),
    "revert": (2.5, 0, 10, 0, False, 2),  # out when the close is back above SMA5
    "sma10": (2.0, 0, 60, 0, False, 1),  # out on a close below SMA10 (from day 3)
    "chand": (2.0, 0, 60, 3, False, 0),  # trail 3 ATR under the highest close
    "half_be": (2.0, 0, 60, 3, True, 0),  # half off at +1R, stop to breakeven, rest trails
    "donch": (2.0, 0, 120, 0, False, 3),  # out on a close below the prior 20-day low
}
EXIT_WORDS = {
    "day1": "stop 1 ATR below the entry; out at the close of the entry day",
    "quick5": "stop 1.5 ATR below the entry, target +2R; out at the close of day 5",
    "time5": "stop 2 ATR below the entry; out at the close of day 5",
    "fixed10": "stop 2 ATR below the entry, target +3R; out at the close of day 10",
    "revert": "stop 2.5 ATR below the entry; out when it closes back above its 5-day average (10 days at most)",
    "sma10": "stop 2 ATR below the entry; from day 3, out on a close below its 10-day average (60 days at most)",
    "chand": "stop 2 ATR below the entry, then trailing 3 ATR under the highest close (60 days at most)",
    "half_be": ("stop 2 ATR below the entry; sell half at +1R and move the stop to breakeven; the rest trails "
                "3 ATR under the highest close (60 days at most)"),
    "donch": "stop 2 ATR below the entry; out at the close when it closes below the prior 20-day low (120 days at most)",
}
CHALLENGER_EXITS = ("half_be", "chand", "donch", "fixed10")
TIER_BPS = np.array([10.0, 15.0, 25.0, 5.0])  # cost a side: large, mid, small, ETF
OPEN_EXTRA_BPS = 10.0
MAX_HOLD = max(v[2] for v in EXITS.values())


@njit(parallel=True, cache=True)
def _sim(O, H, L, C, A, S5, S10, LL, base, bps, k, tgt, hold, trail, partial, rule, open_extra):
    T, N = O.shape
    Rg = np.full((T, N), np.nan, np.float32)
    cR = np.full((T, N), np.nan, np.float32)
    ex = np.full((T, N), -1, np.int32)
    for j in prange(N):
        cb = bps[j]
        for t in range(T - 1):
            if not base[t, j]:
                continue
            e = t + 1
            entry = O[e, j]
            a = A[t, j]
            if np.isnan(entry) or np.isnan(a) or a <= 0 or entry <= 0:
                continue
            risk = k * a
            stop = entry - risk
            target = entry + tgt * risk if tgt > 0 else 1e18
            half = False
            realized = 0.0
            maxc = entry
            exitp = np.nan
            xi = -1
            last = e
            d = e
            while d < T:
                c = C[d, j]
                if np.isnan(c):
                    d += 1
                    continue
                o = O[d, j]
                h = H[d, j]
                lo = L[d, j]
                last = d
                if d > e and o <= stop:
                    exitp = o
                    xi = d
                    break
                if lo <= stop:
                    exitp = stop
                    xi = d
                    break
                if partial and not half and h >= entry + risk:
                    px = entry + risk
                    if d > e and o > px:
                        px = o
                    realized = 0.5 * (px - entry)
                    half = True
                    if stop < entry:
                        stop = entry
                    if lo <= stop and d > e:
                        exitp = stop
                        xi = d
                        break
                if h >= target:
                    exitp = target
                    if d > e and o > target:
                        exitp = o
                    xi = d
                    break
                held = d - e + 1
                if rule == 1 and held >= 3 and c < S10[d, j]:
                    exitp = c
                    xi = d
                    break
                if rule == 2 and c > S5[d, j]:
                    exitp = c
                    xi = d
                    break
                if rule == 3 and c < LL[d, j]:
                    exitp = c
                    xi = d
                    break
                if held >= hold:
                    exitp = c
                    xi = d
                    break
                if c > maxc:
                    maxc = c
                if trail > 0:
                    s2 = maxc - trail * a
                    if s2 > stop:
                        stop = s2
                d += 1
            settled = xi >= 0
            if not settled:  # data ran out: marked at the last close, and flagged as still open
                exitp = C[last, j]
            frac = 0.5 if half else 1.0
            gross = realized + frac * (exitp - entry)
            out_notional = (0.5 * (entry + risk) + 0.5 * exitp) if half else exitp
            cost = (entry * (cb + open_extra) + out_notional * cb) * 1e-4
            Rg[t, j] = gross / risk
            cR[t, j] = cost / risk
            ex[t, j] = xi if settled else T  # T = not settled yet (still open at the last bar)
    return Rg, cR, ex


@njit(parallel=True, cache=True)
def one_at_a_time(M, ex):
    """One open trade per symbol: a pick while that symbol's previous trade is still open is skipped."""
    T, N = M.shape
    out = np.zeros((T, N), np.bool_)
    for j in prange(N):
        free = -1
        for t in range(T):
            if M[t, j] and ex[t, j] >= 0 and t + 1 > free:
                out[t, j] = True
                free = ex[t, j]
    return out


def simulate(arrays: dict, base: np.ndarray, tier: np.ndarray, exit_name: str):
    """Gross R, cost in R and exit day index for every base cell under one exit.
    ex[t, j] = the day index the trade ended; T if it was still open at the last bar; -1 no trade."""
    if not HAVE_NUMBA:
        warnings.warn("numba is not installed: the exit simulator runs as plain Python and is very slow. "
                      "pip install -r desk/quant/requirements.txt", RuntimeWarning, stacklevel=2)
    k, tgt, hold, trail, partial, rule = EXITS[exit_name]
    bps = TIER_BPS[np.asarray(tier, dtype=np.int64)]
    f = lambda key: np.ascontiguousarray(arrays[key], dtype=np.float64)
    return _sim(f("open"), f("high"), f("low"), f("close"), f("atr"), f("sma5"), f("sma10"), f("ll20"),
                np.ascontiguousarray(base), bps, float(k), float(tgt), int(hold), float(trail), bool(partial),
                int(rule), OPEN_EXTRA_BPS)
