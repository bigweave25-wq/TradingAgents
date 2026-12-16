"""Indicators, entry signals, filters and context for every symbol and day (port of the research's
features.py).

The rule that keeps this honest: every value on row t uses bars up to and including the close of day t
and nothing later. Trades enter at the open of day t+1. The only forward-looking piece is `base`, which
asks whether a next-day open exists at all (a trade needs one); it is a sample filter, not a feature.

Indicators are computed lazily and cached, so a feature in the library only pays for what it uses.
"""
from __future__ import annotations

from functools import cached_property

import numpy as np
import pandas as pd

from .data import Panel


class Indicators:
    def __init__(self, panel: Panel):
        self.panel = panel
        self.dates = pd.DatetimeIndex(panel.dates.astype("datetime64[ns]"))
        self.syms = list(panel.syms)
        mk = lambda a: pd.DataFrame(a, index=self.dates, columns=self.syms)
        self.O, self.H, self.L, self.C, self.V = (mk(panel.open), mk(panel.high), mk(panel.low),
                                                  mk(panel.close), mk(panel.volume))
        self._sma, self._ema, self._rsi, self._hh = {}, {}, {}, {}

    # ---- helpers -------------------------------------------------------------------------------
    def frame(self, a) -> pd.DataFrame:
        return pd.DataFrame(a, index=self.dates, columns=self.syms)

    def broadcast(self, s: pd.Series) -> pd.DataFrame:
        """A market-wide series (one value a day) repeated for every symbol."""
        return self.frame(np.repeat(np.asarray(s, dtype=float)[:, None], len(self.syms), 1))

    def sma(self, n):
        if n not in self._sma:
            self._sma[n] = self.C.rolling(n, min_periods=n).mean()
        return self._sma[n]

    def ema(self, n):
        if n not in self._ema:
            self._ema[n] = self.C.ewm(span=n, adjust=False, min_periods=n).mean()
        return self._ema[n]

    def rsi(self, n):
        if n not in self._rsi:
            d = self.C.diff()
            up = d.clip(lower=0).ewm(alpha=1 / n, adjust=False, min_periods=n).mean()
            dn = (-d.clip(upper=0)).ewm(alpha=1 / n, adjust=False, min_periods=n).mean()
            self._rsi[n] = 100 - 100 / (1 + up / dn.replace(0, np.nan))
        return self._rsi[n]

    def hh(self, n):
        """Highest high of the n days before today."""
        if n not in self._hh:
            self._hh[n] = self.H.rolling(n, min_periods=n).max().shift(1)
        return self._hh[n]

    @staticmethod
    def cross(a, b):
        return (a > b) & (a.shift(1) <= b.shift(1))

    # ---- core indicators -----------------------------------------------------------------------
    @cached_property
    def pc(self):
        return self.C.shift(1)

    @cached_property
    def tr(self):
        H, L, pc = self.H.to_numpy(), self.L.to_numpy(), self.pc.to_numpy()
        with np.errstate(invalid="ignore"):
            return self.frame(np.fmax(np.fmax(H - L, np.abs(H - pc)), np.abs(L - pc)))

    @cached_property
    def atr(self):
        return self.tr.rolling(20, min_periods=20).mean()

    @cached_property
    def ll20(self):
        return self.L.rolling(20, min_periods=20).min().shift(1)

    @cached_property
    def maxh252(self):
        return self.H.rolling(252, min_periods=252).max()

    @cached_property
    def maxc252(self):
        return self.C.rolling(252, min_periods=252).max()

    @cached_property
    def pth(self):
        return self.C / self.maxh252

    @cached_property
    def new52(self):
        return self.C > self.maxc252.shift(1)

    @cached_property
    def ath(self):
        cummax = self.C.cummax().shift(1)
        count = self.C.notna().cumsum()
        return (self.C > cummax) & (count > 504)

    @cached_property
    def days_hi(self):
        at_hi = (self.C >= self.maxc252).astype(float)
        idx = self.frame(np.arange(len(self.C))[:, None].repeat(self.C.shape[1], 1).astype(float))
        last_hi = idx.where(at_hi > 0).ffill()
        return idx - last_hi

    @cached_property
    def vavg(self):
        return self.V.rolling(50, min_periods=50).mean().shift(1)

    @cached_property
    def rvol(self):
        return self.V / self.vavg

    @cached_property
    def dvol(self):
        return (self.C * self.V).rolling(50, min_periods=50).mean()

    @cached_property
    def r121(self):
        return self.C.shift(21) / self.C.shift(252) - 1

    @cached_property
    def mom(self):
        return self.r121.rank(axis=1, pct=True)

    @cached_property
    def mom3(self):
        return (self.C / self.C.shift(63) - 1).rank(axis=1, pct=True)

    @cached_property
    def adx(self):
        H, L = self.H, self.L
        upm, dnm = H.diff(), -L.diff()
        pdm = upm.where((upm > dnm) & (upm > 0), 0.0)
        ndm = dnm.where((dnm > upm) & (dnm > 0), 0.0)
        w = lambda x: x.ewm(alpha=1 / 14, adjust=False, min_periods=14).mean()
        atrw = w(self.tr)
        pdi, ndi = 100 * w(pdm) / atrw, 100 * w(ndm) / atrw
        return w(100 * (pdi - ndi).abs() / (pdi + ndi).replace(0, np.nan))

    @cached_property
    def rng(self):
        return self.H - self.L

    @cached_property
    def ibs(self):
        return (self.C - self.L) / self.rng.replace(0, np.nan)

    @cached_property
    def nr7(self):
        return self.rng <= self.rng.rolling(7, min_periods=7).min()

    @cached_property
    def squeeze(self):
        sd20 = self.C.rolling(20, min_periods=20).std()
        bbu, bbl = self.sma(20) + 2 * sd20, self.sma(20) - 2 * sd20
        e20, atr = self.ema(20), self.atr
        return (bbu < e20 + 1.5 * atr) & (bbl > e20 - 1.5 * atr)

    @cached_property
    def bbl(self):
        sd20 = self.C.rolling(20, min_periods=20).std()
        return self.sma(20) - 2 * sd20

    @cached_property
    def gap(self):
        return self.O / self.pc - 1

    @cached_property
    def obv(self):
        return (np.sign(self.C.diff()).fillna(0) * self.V).cumsum()

    @cached_property
    def template(self):
        C, s = self.C, self.sma
        return ((C > s(150)) & (C > s(200)) & (s(150) > s(200)) & (s(200) > s(200).shift(21))
                & (s(50) > s(150)) & (C > s(50)) & (C >= 1.3 * self.L.rolling(252, min_periods=252).min())
                & (C >= 0.75 * self.maxh252) & (self.mom >= 0.7))

    @cached_property
    def atrp(self):
        return self.atr / self.C

    @cached_property
    def volrank(self):
        return self.atrp.rank(axis=1, pct=True)

    @cached_property
    def spy(self) -> pd.Series:
        if "SPY" not in self.C.columns:
            raise SystemExit("The panel needs SPY (market regime and relative strength use it)")
        return self.C["SPY"]

    @cached_property
    def regime(self):
        spy = self.spy
        return self.broadcast((spy > spy.rolling(200).mean()).astype(float)) > 0

    @cached_property
    def spy12(self):
        return self.broadcast(self.spy / self.spy.shift(252) - 1)

    @cached_property
    def month_end(self):
        """True on the last trading day of a month. The next panel date decides it; on the panel's last
        day (no next date yet) the next weekday decides it, as the exchange calendar is known ahead."""
        d = self.dates
        nxt = np.empty(len(d), dtype="datetime64[ns]")
        nxt[:-1] = d.values[1:]
        if len(d):
            nxt[-1] = (d[-1] + pd.offsets.BDay(1)).to_datetime64()
        me = pd.DatetimeIndex(nxt).to_period("M") != d.to_period("M")
        return self.broadcast(me.astype(float)) > 0

    @cached_property
    def above200(self):
        return self.C > self.sma(200)

    @cached_property
    def macd_cross(self):
        C = self.C
        macd = C.ewm(span=12, adjust=False).mean() - C.ewm(span=26, adjust=False).mean()
        return self.cross(macd, macd.ewm(span=9, adjust=False).mean())

    # ---- the research's 24 entry signals --------------------------------------------------------
    def signals(self) -> dict:
        C, H, L, O = self.C, self.H, self.L, self.O
        hh, sma, ema, cross = self.hh, self.sma, self.ema, self.cross
        a200, rvol, adx, atr = self.above200, self.rvol, self.adx, self.atr
        e13 = ema(13)
        return {
            "breakout20": lambda: C > hh(20),
            "breakout55": lambda: C > hh(55),
            "high52": lambda: self.new52,
            "ath10y": lambda: self.ath,
            "template_break": lambda: self.template & (C > hh(20)),
            "rsi2_revert": lambda: a200 & (self.rsi(2) < 10),
            "ibs_low": lambda: a200 & (self.ibs < 0.15),
            "nr7_break": lambda: self.nr7.shift(1, fill_value=False) & (C > H.shift(1)),
            "squeeze_fire": lambda: self.squeeze.shift(1, fill_value=False) & ~self.squeeze & (C > sma(20)),
            "ema_cross": lambda: cross(ema(20), ema(50)) & a200,
            "bb_lower": lambda: (C < self.bbl) & a200,
            "turtle_soup": lambda: (L < self.ll20) & (C > self.ll20),
            "gap_go": lambda: (self.gap >= 0.04) & (rvol >= 2.5) & (C > O),
            "mom_12_1": lambda: self.month_end & (self.mom >= 0.9),
            "stage2": lambda: cross(C, sma(150)) & (sma(150) >= sma(150).shift(10)) & (rvol >= 1.5),
            "holy_grail": lambda: (adx > 30) & (adx > adx.shift(1)) & (L <= ema(20)) & (C > ema(20)) & (C > O),
            "engulfing": lambda: (C.shift(1) < O.shift(1)) & (O <= C.shift(1)) & (C >= O.shift(1)) & (C > O),
            "obv_break": lambda: (self.obv > self.obv.rolling(20, min_periods=20).max().shift(1)) & (C > sma(50)),
            "kullamaggie": lambda: (self.mom3 >= 0.97) & (C > hh(20)) & (atr < atr.shift(10)),
            "oops": lambda: (O < L.shift(1)) & (C > L.shift(1)),
            "hyz_highvol": lambda: (self.volrank >= 0.8) & cross(C, sma(50)),
            "elder_ray": lambda: (e13 > e13.shift(1)) & (L - e13 < 0) & (L - e13 > (L - e13).shift(1)),
            "pullback_trend": lambda: self.template & (C < sma(10)) & (C > sma(50)),
            "macd_cross": lambda: self.macd_cross & a200,
        }

    # ---- the research's 9 filters (kept for the grid; the formula uses context instead) ----------
    def filters(self) -> dict:
        return {
            "none": lambda: None,
            "regime": lambda: self.regime,
            "trend200": lambda: self.above200,
            "rvol15": lambda: self.rvol >= 1.5,
            "template": lambda: self.template,
            "near_high": lambda: self.pth >= 0.9,
            "mom70": lambda: self.mom >= 0.7,
            "adx20": lambda: self.adx > 20,
            "regime_rvol": lambda: self.regime & (self.rvol >= 1.5),
        }

    # ---- samples ------------------------------------------------------------------------------
    @cached_property
    def liquid(self) -> np.ndarray:
        """The research base filter without the next-open condition: price >= 5, 50-day average dollar
        volume >= $5M, a usable ATR. This is what `score` uses on the latest day."""
        return ((self.C >= 5) & (self.dvol >= 5e6) & (self.atr > 0)).fillna(False).to_numpy(bool)

    @cached_property
    def base(self) -> np.ndarray:
        """Cells a trade could have been taken from: liquid on day t and an open exists on day t+1."""
        nxt = self.O.shift(-1).notna().to_numpy(bool)
        return self.liquid & nxt

    def arrays(self) -> dict:
        """What the exit simulator needs."""
        f = lambda x: np.ascontiguousarray(x.to_numpy(np.float64))
        return {"open": f(self.O), "high": f(self.H), "low": f(self.L), "close": f(self.C),
                "atr": f(self.atr), "sma5": f(self.sma(5)), "sma10": f(self.sma(10)), "ll20": f(self.ll20)}


def to_array(x) -> np.ndarray:
    """A feature's output as a float32 (T, N) array. Booleans become 0/1; missing booleans are 0."""
    if isinstance(x, pd.DataFrame):
        if all(dt == bool for dt in x.dtypes):
            return x.to_numpy(bool).astype(np.float32)
        if any(dt == object for dt in x.dtypes):
            return x.astype(float).to_numpy(np.float32)
        return x.to_numpy(np.float32)
    a = np.asarray(x)
    return a.astype(np.float32)
