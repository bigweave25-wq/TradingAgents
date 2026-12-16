"""Load the desk's offline daily bars into one aligned panel (days x symbols).

Layout (the desk's offline layout): <bars>/daily/<SYM>.json is a list of
{date, open, high, low, close, volume}; <bars>/universe.json maps SYM -> "large" | "mid" | "small".
Symbols not in universe.json (ETFs and the rest) get tier "etf".

The calendar is SPY's dates. A bar on a date SPY does not have is dropped. A bad bar (low <= 0,
high < low, close <= 0) is dropped and counted; the cell stays empty (NaN), as in the research.
"""
from __future__ import annotations

import hashlib
import json
import os
from dataclasses import dataclass, field

import numpy as np

TIERS = ("large", "mid", "small", "etf")
FIELDS = ("open", "high", "low", "close", "volume")


@dataclass
class Panel:
    dates: np.ndarray  # datetime64[D], shape (T,)
    syms: list
    tier: np.ndarray  # int, shape (N,): 0 large, 1 mid, 2 small, 3 etf/other
    open: np.ndarray
    high: np.ndarray
    low: np.ndarray
    close: np.ndarray
    volume: np.ndarray
    bad_bars: int = 0
    _hash: str = field(default="", repr=False)

    @property
    def T(self) -> int:
        return len(self.dates)

    @property
    def N(self) -> int:
        return len(self.syms)

    def data_hash(self) -> str:
        """Fingerprint of every number in the panel: the cache key for features and outcomes."""
        if not self._hash:
            h = hashlib.sha256()
            h.update(self.dates.astype("datetime64[D]").astype(np.int64).tobytes())
            h.update("\n".join(self.syms).encode())
            h.update(np.asarray(self.tier, np.int64).tobytes())
            for k in FIELDS:
                h.update(np.ascontiguousarray(getattr(self, k)).tobytes())
            self._hash = h.hexdigest()[:16]
        return self._hash

    def upto(self, last_date) -> "Panel":
        """The panel as it stood at the close of last_date (nothing after it). Used to replay history."""
        last = np.datetime64(last_date, "D")
        n = int(np.searchsorted(self.dates, last, side="right"))
        return Panel(self.dates[:n].copy(), list(self.syms), self.tier.copy(),
                     *(getattr(self, k)[:n].copy() for k in FIELDS), bad_bars=self.bad_bars)

    def to_npz(self, path: str) -> None:
        np.savez(path, dates=self.dates.astype("datetime64[D]").astype(np.int64), syms=np.array(self.syms),
                 tier=self.tier, bad_bars=self.bad_bars, **{k: getattr(self, k) for k in FIELDS})

    @staticmethod
    def from_npz(path: str) -> "Panel":
        z = np.load(path, allow_pickle=False)
        return Panel(z["dates"].astype("datetime64[D]"), [str(s) for s in z["syms"]], z["tier"],
                     *(z[k] for k in FIELDS), bad_bars=int(z["bad_bars"]))


def bars_dir_from(arg: str | None) -> str:
    d = arg or os.environ.get("DESK_OFFLINE_BARS")
    if not d:
        raise SystemExit("No bars: pass --bars DIR or set DESK_OFFLINE_BARS")
    if not os.path.isdir(os.path.join(d, "daily")):
        raise SystemExit(f"{d} has no daily/ folder (expected daily/<SYM>.json)")
    return d


def _files_key(bars: str) -> str:
    h = hashlib.sha256()
    daily = os.path.join(bars, "daily")
    for f in sorted(os.listdir(daily)):
        if f.endswith(".json"):
            st = os.stat(os.path.join(daily, f))
            h.update(f"{f}:{st.st_size}:{st.st_mtime_ns}\n".encode())
    u = os.path.join(bars, "universe.json")
    if os.path.exists(u):
        st = os.stat(u)
        h.update(f"universe:{st.st_size}:{st.st_mtime_ns}".encode())
    return h.hexdigest()[:16]


def load_panel(bars: str, cache_dir: str | None = None) -> Panel:
    """Read every daily/<SYM>.json into a panel. With cache_dir, a parsed copy is kept and reused while
    the files are unchanged (same names, sizes and modification times)."""
    cache = None
    if cache_dir:
        os.makedirs(cache_dir, exist_ok=True)
        cache = os.path.join(cache_dir, f"panel_{_files_key(bars)}.npz")
        if os.path.exists(cache):
            return Panel.from_npz(cache)
    daily = os.path.join(bars, "daily")
    upath = os.path.join(bars, "universe.json")
    uni = json.load(open(upath)) if os.path.exists(upath) else {}
    syms = sorted(f[:-5] for f in os.listdir(daily) if f.endswith(".json"))
    if "SPY" in syms:
        dates = sorted({b["date"] for b in json.load(open(os.path.join(daily, "SPY.json")))})
    else:  # no SPY: the union of every symbol's dates
        ds = set()
        for s in syms:
            ds.update(b["date"] for b in json.load(open(os.path.join(daily, s + ".json"))))
        dates = sorted(ds)
    di = {d: i for i, d in enumerate(dates)}
    T, N = len(dates), len(syms)
    P = {k: np.full((T, N), np.nan) for k in FIELDS}
    bad = 0
    for j, s in enumerate(syms):
        try:
            rows = json.load(open(os.path.join(daily, s + ".json")))
        except (OSError, ValueError):
            bad += 1
            continue
        for b in rows:
            i = di.get(b.get("date"))
            if i is None:
                continue
            try:
                vals = [float(b[k]) for k in FIELDS]
            except (KeyError, TypeError, ValueError):
                bad += 1
                continue
            o, h, lo, c, v = vals
            if not (lo > 0 and h >= lo and c > 0) or not np.all(np.isfinite(vals)):
                bad += 1
                continue
            for k, x in zip(FIELDS, vals):
                P[k][i, j] = x
    tier = np.array([{"large": 0, "mid": 1, "small": 2}.get(uni.get(s), 3) for s in syms], dtype=np.int64)
    p = Panel(np.array(dates, dtype="datetime64[D]"), syms, tier, *(P[k] for k in FIELDS), bad_bars=bad)
    if cache:
        p.to_npz(cache)
    return p
