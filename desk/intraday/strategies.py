"""Intraday day-trade ideas on minute bars: pure functions, long only, no network, no orders.

A day is the regular session's 1-minute bars of one stock (numpy arrays). Every idea enters at a bar's open
after a signal on the previous bar's close, so nothing looks ahead; stops and targets are checked on the
1-minute bars, the stop first when both could have been hit in the same minute. Costs: slippage against
the trader on both sides and a commission in basis points.
"""

from __future__ import annotations

from dataclasses import dataclass

import numpy as np

SESSION_MIN = 390  # 09:30 to 16:00


@dataclass(frozen=True)
class Costs:
    slip: float = 0.0005  # 5 bps each side
    comm: float = 0.00007  # commission about 0.7 bps each side at a $5,000 ticket


@dataclass
class Day:
    mins: np.ndarray  # minutes after 09:30
    o: np.ndarray
    h: np.ndarray
    l: np.ndarray
    c: np.ndarray
    v: np.ndarray

    def __post_init__(self) -> None:
        self._frames: dict[int, Bars] = {}
        tp = (self.h + self.l + self.c) / 3.0
        cv = np.cumsum(self.v)
        self.vwap = np.where(cv > 0, np.cumsum(tp * self.v) / np.where(cv > 0, cv, 1), self.c)

    def first_volume(self, minutes: int = 5) -> float:
        return float(self.v[self.mins < minutes].sum())

    def frame(self, tf: int) -> "Bars":
        """The day's bars at a coarser time frame (1, 5, 15, 60 minutes), aligned to the 09:30 open."""
        if tf not in self._frames:
            self._frames[tf] = self._build(tf)
        return self._frames[tf]

    def _build(self, tf: int) -> "Bars":
        if tf == 1:
            return Bars(self.mins.copy(), self.o, self.h, self.l, self.c, self.v, self.vwap)
        g = self.mins // tf
        first = np.flatnonzero(np.diff(g, prepend=-1) != 0)
        last = np.append(first[1:] - 1, len(g) - 1)
        return Bars(
            g[first] * tf,
            self.o[first],
            np.maximum.reduceat(self.h, first),
            np.minimum.reduceat(self.l, first),
            self.c[last],
            np.add.reduceat(self.v, first),
            self.vwap[last],
        )


@dataclass
class Bars:
    start: np.ndarray
    o: np.ndarray
    h: np.ndarray
    l: np.ndarray
    c: np.ndarray
    v: np.ndarray
    vwap: np.ndarray


def make_day(rows: list[dict], hour_minute) -> Day | None:
    """Builds a Day from Alpaca bar dicts (t, o, h, l, c, v) whose times are given as minutes after 09:30."""
    pts = sorted((hour_minute(r["t"]), r) for r in rows)
    pts = [(m, r) for m, r in pts if 0 <= m < SESSION_MIN and r["v"] is not None and r["o"] > 0]
    if len(pts) < 30:
        return None
    return Day(
        np.array([m for m, _ in pts], dtype=int),
        np.array([r["o"] for _, r in pts], dtype=float),
        np.array([r["h"] for _, r in pts], dtype=float),
        np.array([r["l"] for _, r in pts], dtype=float),
        np.array([r["c"] for _, r in pts], dtype=float),
        np.array([r["v"] for _, r in pts], dtype=float),
    )


def _simulate(day: Day, i: int, stop: float, target: float | None, costs: Costs) -> dict | None:
    """Enter at the open of 1-minute bar `i` (plus slippage), stop below, optional target, else the close."""
    ep = float(day.o[i]) * (1 + costs.slip)
    if not stop < ep:
        return None
    risk = ep - stop
    lo, hi = day.l[i:], day.h[i:]
    s = np.flatnonzero(lo <= stop)
    t = np.flatnonzero(hi >= target) if target is not None else np.array([], dtype=int)
    s0 = int(s[0]) if len(s) else None
    t0 = int(t[0]) if len(t) else None
    if s0 is not None and (t0 is None or s0 <= t0):
        px = min(float(day.o[i + s0]), stop) if s0 > 0 else stop
        kind = "stop"
    elif t0 is not None:
        px = max(float(day.o[i + t0]), target) if t0 > 0 else target  # type: ignore[arg-type]
        kind = "target"
    else:
        px, kind = float(day.c[-1]), "close"
    exit_net = px * (1 - costs.slip)
    comm = 2 * costs.comm * ep
    gross = (px - float(day.o[i])) / risk
    net = (exit_net - ep - comm) / risk
    return {"R": net, "Rg": gross, "pct": (exit_net - ep - comm) / ep * 100, "risk": risk / ep, "exit": kind}


def _risk_ok(ep: float, stop: float, lo: float = 0.002, hi: float = 0.06) -> bool:
    return lo <= (ep - stop) / ep <= hi


LAST_ENTRY = 360  # no new entries after 15:30


def orb(day: Day, or_min: int, tf: int, exit_mode: str, use_vwap: bool, costs: Costs, rr: float = 2.0) -> dict | None:
    """Opening-range breakout: the first bar of `tf` minutes that closes above the high of the first `or_min`
    minutes, with its close above VWAP if asked; entry next bar, stop at the range low, exit at the close or
    `rr` times the risk."""
    first = day.mins < or_min
    if not first.any():
        return None
    orh, orl = float(day.h[first].max()), float(day.l[first].min())
    b = day.frame(tf)
    ok = (b.start >= or_min) & (b.start <= LAST_ENTRY) & (b.c > orh)
    if use_vwap:
        ok &= b.c > b.vwap
    k = np.flatnonzero(ok)
    if not len(k) or k[0] + 1 >= len(b.o):
        return None
    j = int(np.searchsorted(day.mins, b.start[k[0] + 1]))
    if j >= len(day.o):
        return None
    ep = float(day.o[j]) * (1 + costs.slip)
    if not _risk_ok(ep, orl):
        return None
    target = ep + rr * (ep - orl) if exit_mode == "2R" else None
    return _simulate(day, j, orl, target, costs)


def gap_pullback(day: Day, costs: Costs, exit_mode: str, rr: float = 2.0, last_min: int = 60) -> dict | None:
    """A gap-up's micro pullback: after the first 5 minutes, a 1-minute bar that closes below the previous
    bar's low while the price is above VWAP is the dip; the first later bar that closes above the dip bar's
    high is the entry (next open), stop at the dip's low. Only in the first hour."""
    i0 = int(np.searchsorted(day.mins, 5))
    dip = None
    for i in range(max(i0, 1), min(len(day.c) - 1, int(np.searchsorted(day.mins, last_min)))):
        if dip is None:
            if day.c[i] < day.l[i - 1] and day.c[i] > day.vwap[i]:
                dip = i
        elif day.c[i] > day.h[dip]:
            ep = float(day.o[i + 1]) * (1 + costs.slip)
            stop = float(day.l[dip:i + 1].min())
            if not _risk_ok(ep, stop):
                return None
            target = ep + rr * (ep - stop) if exit_mode == "2R" else None
            return _simulate(day, i + 1, stop, target, costs)
        elif day.l[i] < day.l[dip]:
            dip = None  # the dip broke down: look for a new one
    return None


def momo(day: Day, tf: int, costs: Costs, rr: float = 2.0) -> dict | None:
    """Intraday momentum breakout on `tf`-minute bars: a close above the highest high of the previous 20
    bars and above VWAP, from the 4th bar on; entry next bar, stop 1.5 average bar ranges below the close,
    target `rr` times the risk, else the close."""
    b = day.frame(tf)
    for i in range(3, len(b.c) - 1):
        if b.start[i] > LAST_ENTRY:
            break
        prior_high = b.h[max(0, i - 20) : i].max()
        if b.c[i] > prior_high and b.c[i] > b.vwap[i]:
            atr = float(np.mean((b.h - b.l)[max(0, i - 14) : i]))
            j = int(np.searchsorted(day.mins, b.start[i + 1]))
            ep = float(day.o[j]) * (1 + costs.slip)
            stop = float(b.c[i]) - 1.5 * atr
            if not _risk_ok(ep, stop):
                return None
            return _simulate(day, j, stop, ep + rr * (ep - stop), costs)
    return None


def control_open_to_close(day: Day, costs: Costs, after_min: int = 5) -> dict | None:
    """The yardstick: buy the open `after_min` minutes in, sell the close. No stop, so only a % return."""
    j = int(np.searchsorted(day.mins, after_min))
    if j >= len(day.o):
        return None
    ep = float(day.o[j]) * (1 + costs.slip)
    px = float(day.c[-1]) * (1 - costs.slip)
    pct = (px - ep - 2 * costs.comm * ep) / ep * 100
    return {"R": float("nan"), "Rg": float("nan"), "pct": pct, "risk": float("nan"), "exit": "close"}


# The configurations, by id.
OR_TF = [(1, 1), (5, 1), (5, 5), (15, 1), (15, 5), (15, 15), (30, 1), (30, 5), (30, 15)]


def configs() -> list[tuple[str, dict]]:
    out: list[tuple[str, dict]] = []
    for or_min, tf in OR_TF:
        for exit_mode in ("close", "2R"):
            for vw in (0, 1):
                out.append((f"orb|or{or_min}|tf{tf}|{exit_mode}|vwap{vw}", dict(kind="orb", or_min=or_min, tf=tf, exit_mode=exit_mode, vwap=bool(vw))))
    for gmin in (4, 10):
        for exit_mode in ("close", "2R"):
            out.append((f"gapgo|gap{gmin}|{exit_mode}", dict(kind="gapgo", gmin=gmin, exit_mode=exit_mode)))
            out.append((f"gappb|gap{gmin}|{exit_mode}", dict(kind="gappb", gmin=gmin, exit_mode=exit_mode)))
    for tf in (1, 5, 15, 60):
        out.append((f"momo|tf{tf}", dict(kind="momo", tf=tf)))
    out.append(("control|open5-to-close", dict(kind="control")))
    return out


CONFIGS = configs()


def run_config(cfg: dict, day: Day, gap_pct: float, sip: bool, price: float, costs: Costs, price_band=(5.0, 50.0)) -> dict | None:
    kind = cfg["kind"]
    if kind == "orb":
        return orb(day, cfg["or_min"], cfg["tf"], cfg["exit_mode"], cfg["vwap"], costs)
    if kind in ("gapgo", "gappb"):
        # the gap-up day trade: a real gap, unusual volume in the first 5 minutes, a price in the band
        if gap_pct < cfg["gmin"] or not sip or not (price_band[0] <= price <= price_band[1]):
            return None
        if kind == "gapgo":
            return orb(day, 5, 1, cfg["exit_mode"], True, costs)
        return gap_pullback(day, costs, cfg["exit_mode"])
    if kind == "momo":
        return momo(day, cfg["tf"], costs)
    if kind == "control":
        return control_open_to_close(day, costs)
    raise ValueError(kind)
