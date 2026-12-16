"""The lab: everything the formula is fitted and judged on, built once per run and cached on disk.

- rows: the candidate cells (symbol, day) where at least one of the 24 entry signals fired and the stock was
  liquid (price >= $5, 50-day dollar volume >= $5M). Sorted by day, so each day is one contiguous slice.
- columns: every library feature's value on those rows (raw). A fit fills missing values with the median
  and clips extremes at the 0.5% / 99.5% points, and those points come from that fit's own training
  window only (each walk-forward fold, the holdout fit and the live fit have their own).
- outcomes: for each exit, the net R (after costs) of entering at the next open, and the day it ended.
- calendar: the training start, the walk-forward test years and the holdout (the most recent 12 months).
- Gram sums: for each fit (each test-year start, the holdout start, the data end) and exit, the sums of
  x x' and x y over its purged training rows, so a ridge fit on any feature subset is a small matrix
  solve instead of a pass over a million rows.

Anti-leakage rules, all enforced here:
- a feature on day t uses bars up to the close of day t only (tests/test_lookahead.py checks each one);
- the trade enters at the open of t+1;
- a training row counts only if its trade had already ENDED before the test window starts (purge: a trade
  still open at the boundary, up to the exit's max hold, is left out);
- the window only grows (expanding), and the holdout is never in a walk-forward fit.
"""
from __future__ import annotations

import glob
import hashlib
import os
import shutil
import time
from dataclasses import dataclass

import numpy as np

from . import library
from .data import Panel
from .features import Indicators
from .outcomes import CHALLENGER_EXITS, EXITS, MAX_HOLD, simulate

CLIP_Y = (-3.0, 8.0)
CLIP_Q = (0.5, 99.5)


@dataclass
class Calendar:
    train_start: int  # day index
    folds: list  # [(test_start, test_end)] day indices, walk-forward test windows
    holdout: tuple  # (start, end) day indices: the most recent 12 months


def make_calendar(dates: np.ndarray, holdout_days: int = 365, warm_days: int = 300,
                  first_test_year: int | None = None) -> Calendar:
    d = dates.astype("datetime64[D]")
    T = len(d)
    # Training starts on the first January 1st after a warm-up (the 252-day features need a year of bars).
    warm_end = d[0] + np.timedelta64(warm_days, "D")
    jan = warm_end.astype("datetime64[Y]").astype("datetime64[D]")
    train_start_date = jan if warm_end == jan else (warm_end.astype("datetime64[Y]") + np.timedelta64(1, "Y")).astype("datetime64[D]")
    ts = int(np.searchsorted(d, train_start_date))
    hs = int(np.searchsorted(d, d[-1] - np.timedelta64(holdout_days - 1, "D")))
    fy = first_test_year or (int(d[ts].astype("datetime64[Y]").astype(int)) + 1970 + 2)
    folds = []
    y = fy
    while True:
        s = int(np.searchsorted(d, np.datetime64(f"{y}-01-01")))
        if s >= hs:
            break
        e = min(int(np.searchsorted(d, np.datetime64(f"{y + 1}-01-01"))), hs)
        if e > s:
            folds.append((s, e))
        y += 1
    if not folds:
        raise SystemExit("Not enough history: the walk-forward needs at least one test year before the "
                         "12-month holdout (about 4 years of bars)")
    return Calendar(ts, folds, (hs, T))


class Lab:
    def __init__(self, panel: Panel, cache_dir: str | None = None, feature_names: list | None = None,
                 exits=CHALLENGER_EXITS, log=print, train: bool = True):
        t0 = time.time()
        self.panel, self.log = panel, log
        self.T, self.N = panel.T, panel.N
        self.dates = panel.dates.astype("datetime64[D]")
        self.tier = np.asarray(panel.tier, np.int64)
        self.cal = make_calendar(self.dates) if train else None
        self.month = (self.dates.astype("datetime64[M]") - self.dates[0].astype("datetime64[M]")).astype(np.int64)
        self.key = panel.data_hash()
        self.cache = None
        if cache_dir:
            self.cache = os.path.join(cache_dir, f"lab_{self.key}")
            os.makedirs(self.cache, exist_ok=True)
            for old in glob.glob(os.path.join(cache_dir, "lab_*")):  # keep one data version on disk
                if old != self.cache:
                    shutil.rmtree(old, ignore_errors=True)
        self._ind = None
        self.names = list(feature_names or library.REGISTRY)
        self._rows()
        self.raw = {n: self._column(n) for n in self.names}
        self.exits = list(dict.fromkeys(exits))
        if train:
            self._prepare()
            self.out = {e: self._outcomes(e) for e in self.exits}
            self._grams()
        self._ind = None  # free the indicator tables
        log(f"lab ready: {self.N} symbols, {self.T} days, {len(self.t):,} candidate rows, "
            f"{len(self.names)} features, {len(self.exits)} exits ({time.time() - t0:.0f}s)")

    # ---- building ------------------------------------------------------------------------------------
    @property
    def ind(self) -> Indicators:
        if self._ind is None:
            self._ind = Indicators(self.panel)
        return self._ind

    def _path(self, name):
        return os.path.join(self.cache, name) if self.cache else None

    def _rows(self):
        p = self._path("rows.npz")
        if p and os.path.exists(p):
            z = np.load(p)
            self.t, self.j, self.base_row, self.liquid_last = z["t"], z["j"], z["base"], z["liquid_last"]
            self.base = z["base_grid"]
        else:
            ind = self.ind
            cand = library.any_signal(ind) & ind.liquid
            self.t, self.j = (a.astype(np.int32) for a in np.nonzero(cand))
            self.base = ind.base
            self.base_row = self.base[self.t, self.j]
            self.liquid_last = ind.liquid[-1]
            if p:
                np.savez(p, t=self.t, j=self.j, base=self.base_row, liquid_last=self.liquid_last, base_grid=self.base)
        self.day_start = np.searchsorted(self.t, np.arange(self.T + 1)).astype(np.int64)

    def day_slice(self, a: int, b: int) -> slice:
        """Rows for days [a, b)."""
        return slice(int(self.day_start[a]), int(self.day_start[b]))

    def _column(self, name):
        f = library.REGISTRY[name]
        p = self._path(f"f_{name.replace(':', '_')}_{f.fingerprint}.npy")
        if p and os.path.exists(p):
            return np.load(p)
        col = f.compute(self.ind)
        if col.shape != (self.T, self.N):
            raise ValueError(f"feature {name} returned shape {col.shape}, expected {(self.T, self.N)}")
        v = col[self.t, self.j].astype(np.float32)
        v[~np.isfinite(v)] = np.nan
        if p:
            np.save(p, v)
        return v

    def fit_ends(self) -> list[int]:
        """Every day a fit's training stops at: each walk-forward test start, the holdout start, and the
        end of the data (the live fit)."""
        return sorted({s for s, _ in self.cal.folds} | {self.cal.holdout[0], self.T})

    def _bounds(self, end: int) -> dict:
        """Median and 0.5% / 99.5% clip points of every feature, from that fit's own training window
        [train_start, end) only (a fixed random sample of at most 400,000 rows, for speed)."""
        sl = self.day_slice(self.cal.train_start, end)
        n = sl.stop - sl.start
        idx = None
        if n > 400_000:
            idx = np.sort(np.random.default_rng(0).choice(n, 400_000, replace=False)) + sl.start
        out = {}
        for name in self.names:
            v = self.raw[name][sl] if idx is None else self.raw[name][idx]
            v = v[np.isfinite(v)]
            if len(v) == 0:
                out[name] = dict(median=0.0, lo=0.0, hi=0.0)
                continue
            lo, med, hi = np.percentile(v, [CLIP_Q[0], 50, CLIP_Q[1]])
            out[name] = dict(median=float(med), lo=float(lo), hi=float(hi))
        return out

    def prepared(self, rows, end: int) -> np.ndarray:
        """Feature matrix for some rows (a slice or index array) with the fill-ins and clip points of the
        fit that ends at `end`."""
        b = self.bounds_at[end]
        X = np.empty((len(self.t[rows]), len(self.names)), np.float32)
        for i, n in enumerate(self.names):
            X[:, i] = prepare_column(self.raw[n][rows], b[n]["median"], b[n]["lo"], b[n]["hi"])
        return X

    def _prepare(self):
        """self.A: each row prepared with the points of the fit that scores it (its walk-forward fold, or
        the holdout fit). self.prep: the live fit's points (what a new formula stores)."""
        self.col = {n: i for i, n in enumerate(self.names)}
        self.bounds_at = {e: self._bounds(e) for e in self.fit_ends()}
        self.prep = self.bounds_at[self.T]
        self.A = np.empty((len(self.t), len(self.names)), np.float32)
        windows = [(0, self.cal.folds[0][0], self.cal.folds[0][0])] + [(s, e, s) for s, e in self.cal.folds]
        windows.append((self.cal.holdout[0], self.T, self.cal.holdout[0]))
        for a, b, end in windows:
            sl = self.day_slice(a, b)
            if sl.stop > sl.start:
                self.A[sl] = self.prepared(sl, end)

    def _outcomes(self, e):
        p = self._path(f"out_{e}.npz")
        if p and os.path.exists(p):
            z = np.load(p)
            Rg, cR, ex = z["Rg"], z["cR"], z["ex"]
        else:
            ind = self.ind
            Rg, cR, ex = simulate(ind.arrays(), self.base, self.tier, e)
            if p:
                np.savez(p, Rg=Rg, cR=cR, ex=ex)
        net = (Rg - cR).astype(np.float32)
        # Random-entry yardstick: average net R of every eligible entry that day, in that size tier.
        B = np.full((self.T, 4), np.nan)
        ok = self.base & np.isfinite(net)
        for k in range(4):
            cols = self.tier == k
            if cols.any():
                m = ok[:, cols]
                s = np.where(m, net[:, cols], 0).sum(1)
                c = m.sum(1)
                with np.errstate(invalid="ignore", divide="ignore"):
                    B[:, k] = np.where(c > 0, s / np.maximum(c, 1), np.nan)
        y = net[self.t, self.j]
        return dict(net=net, cost=cR, ex=ex, B=B, y=y, ex_row=ex[self.t, self.j], ok=ok)

    def _grams(self):
        """For each fit end and exit: sums of [1,x][1,x]' and [1,x] y over that fit's training rows (signal day
        in [train_start, end), and the trade ENDED before `end`), x prepared with that fit's own points."""
        self.ok_row = self.base_row.copy()
        for e in self.exits:
            self.ok_row &= np.isfinite(self.out[e]["y"])
        key = hashlib.sha256(("|".join(self.names) + "#" + "|".join(self.exits)).encode()).hexdigest()[:12]
        p = self._path(f"grams_{key}.npz")
        if p and os.path.exists(p):
            z = np.load(p)
            self.sums = {(int(k.split("|")[1]), k.split("|")[2]): (z[k], z["Xy|" + k[2:]]) for k in z.files if k.startswith("G|")}
            return
        F = len(self.names) + 1
        ycl = {e: np.clip(self.out[e]["y"].astype(np.float64), *CLIP_Y) for e in self.exits}
        self.sums = {}
        for end in self.fit_ends():
            G = {e: np.zeros((F, F)) for e in self.exits}
            Xy = {e: np.zeros(F) for e in self.exits}
            a0, a1 = int(self.day_start[self.cal.train_start]), int(self.day_start[end])
            for c0 in range(a0, a1, 200_000):
                idx = np.arange(c0, min(c0 + 200_000, a1))
                idx = idx[self.ok_row[idx]]
                X = np.hstack([np.ones((len(idx), 1)), self.prepared(idx, end).astype(np.float64)])
                full = X.T @ X
                for e in self.exits:
                    gone = self.out[e]["ex_row"][idx] >= end  # purge: still open at `end`
                    G[e] += full
                    Xy[e] += X.T @ ycl[e][idx]
                    if gone.any():
                        D = X[gone]
                        G[e] -= D.T @ D
                        Xy[e] -= D.T @ ycl[e][idx[gone]]
            for e in self.exits:
                self.sums[(end, e)] = (G[e], Xy[e])
        if p:
            out = {}
            for (end, e), (g, xy) in self.sums.items():
                out[f"G|{end}|{e}"], out[f"Xy|{end}|{e}"] = g, xy
            np.savez(p, **out)

    def train_sums(self, exit_name: str, end: int):
        """Gram sums of every training row of the fit that ends at `end` (a walk-forward test start, the
        holdout start, or the end of the data)."""
        if (end, exit_name) not in self.sums:
            raise ValueError("training must end at a walk-forward test start, the holdout start or the data end")
        G, Xy = self.sums[(end, exit_name)]
        return G.copy(), Xy.copy()

    def train_mask(self, exit_name: str, end: int) -> np.ndarray:
        """The same training rows as train_sums, as a row mask (used by the tests)."""
        m = self.ok_row & (self.t >= self.cal.train_start) & (self.t < end) & (self.out[exit_name]["ex_row"] < end)
        return m


def prepare_column(raw: np.ndarray, median: float, lo: float, hi: float) -> np.ndarray:
    v = np.where(np.isfinite(raw), raw, median).astype(np.float32)
    return np.clip(v, lo, hi)
