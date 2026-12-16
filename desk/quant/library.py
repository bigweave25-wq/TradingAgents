"""The feature library: every input the formula may use, each with a name, a function and a status.

Status:
  champion   used by the current champion formula
  candidate  waiting to be tried (or tried and not yet good enough)
  retired    dropped by a promoted challenger, or failed its "add" test 3 times; no longer tried

The champion's own feature list (champion.json) decides who is "champion"; <state>/library.json keeps the
retired list and each feature's try count. A feature's `default` status is only where it starts.

ADDING A FEATURE IS ONE FUNCTION. Write it below (or in any module imported before the run) like this:

    @feature("my_idea", basis="Author (year): why it should predict returns")
    def my_idea(ind):
        return ind.C / ind.sma(20) - 1      # a (days x symbols) table; only data up to each day's close

`ind` is a features.Indicators: ind.O, ind.H, ind.L, ind.C, ind.V (pandas tables, one column per symbol)
plus cached helpers (ind.sma(n), ind.ema(n), ind.atr, ind.rvol, ind.spy, ...). Return a DataFrame or a
(days x symbols) array; True/False becomes 1/0. Row t may use bars up to the close of day t and nothing
after: the test suite checks every registered feature for this. The next `improve` run picks it up as a
candidate, tries it in turn, and it joins the champion only if it passes every gate.
"""
from __future__ import annotations

import hashlib
import inspect
from dataclasses import dataclass
from typing import Callable

import numpy as np
import pandas as pd

from .features import Indicators, to_array


@dataclass
class Feature:
    name: str
    fn: Callable
    default: str  # "champion" (in the research formula) or "candidate"
    group: str  # "signal", "context", "tier", "count", "new"
    basis: str = ""

    def compute(self, ind: Indicators) -> np.ndarray:
        with np.errstate(all="ignore"):  # log(0), x/0: become NaN/inf here and are treated as missing
            return to_array(self.fn(ind))

    @property
    def fingerprint(self) -> str:
        """Changes when the function's code changes, so cached values are recomputed."""
        try:
            src = inspect.getsource(self.fn)
        except (OSError, TypeError):
            src = self.name
        return hashlib.sha256((self.name + "\n" + src).encode()).hexdigest()[:12]


REGISTRY: dict[str, Feature] = {}


def feature(name: str, *, status: str = "candidate", group: str = "new", basis: str = ""):
    """Register a feature. See the module docstring."""
    if status not in ("champion", "candidate"):
        raise ValueError("a new feature starts as 'candidate' (or 'champion' for the research seed)")

    def deco(fn):
        REGISTRY[name] = Feature(name, fn, status, group, basis)
        return fn

    return deco


def unregister(name: str) -> None:
    REGISTRY.pop(name, None)


def research_features() -> list[str]:
    """The research formula's 44 inputs, in the research's column order."""
    return [n for n, f in REGISTRY.items() if f.default == "champion"]


# ---- the research's 24 entry signals (1 when the setup fired at today's close) ---------------------
def _signal_names() -> list[str]:
    return ["breakout20", "breakout55", "high52", "ath10y", "template_break", "rsi2_revert", "ibs_low",
            "nr7_break", "squeeze_fire", "ema_cross", "bb_lower", "turtle_soup", "gap_go", "mom_12_1", "stage2",
            "holy_grail", "engulfing", "obv_break", "kullamaggie", "oops", "hyz_highvol", "elder_ray",
            "pullback_trend", "macd_cross"]


SIGNAL_NAMES = _signal_names()


def signal_frame(ind: Indicators, name: str) -> pd.DataFrame:
    cache = ind.__dict__.setdefault("_sig_cache", {})
    if name not in cache:
        cache[name] = ind.signals()[name]().fillna(False).astype(bool)
    return cache[name]


def any_signal(ind: Indicators) -> np.ndarray:
    """Cells where at least one entry signal fired: the formula's candidates (as in the research)."""
    out = np.zeros(ind.C.shape, bool)
    for s in SIGNAL_NAMES:
        out |= signal_frame(ind, s).to_numpy(bool)
    return out


def _sig_feature(sname):
    def fn(ind):
        return signal_frame(ind, sname)

    fn.__name__ = f"sig_{sname}"
    fn.__doc__ = f"1 when the research's '{sname}' entry signal fired at today's close"
    return fn


for _s in SIGNAL_NAMES:
    REGISTRY["sig:" + _s] = Feature("sig:" + _s, _sig_feature(_s), "champion", "signal",
                                    "research grid: 24 published entry setups")

# ---- the research's 17 context features ----------------------------------------------------------
_CTX = {
    "pth": lambda ind: ind.pth,
    "rsi2": lambda ind: ind.rsi(2),
    "rsi14": lambda ind: ind.rsi(14),
    "adx": lambda ind: ind.adx,
    "lrvol": lambda ind: np.log(ind.rvol.clip(0.05, 50)),
    "mom": lambda ind: ind.mom,
    "mom3": lambda ind: ind.mom3,
    "atrp": lambda ind: ind.atrp,
    "d50": lambda ind: ind.C / ind.sma(50) - 1,
    "d200": lambda ind: ind.C / ind.sma(200) - 1,
    "ibs": lambda ind: ind.ibs,
    "gap": lambda ind: ind.gap,
    "ldays_hi": lambda ind: np.log1p(ind.days_hi),
    "regime": lambda ind: ind.regime.astype(float),
    "spy12": lambda ind: ind.spy12,
    "template": lambda ind: ind.template.astype(float),
    "squeeze": lambda ind: ind.squeeze.astype(float),
}
for _k, _f in _CTX.items():
    REGISTRY[_k] = Feature(_k, _f, "champion", "context", "research context feature")


@feature("tier1", status="champion", group="tier", basis="size tier: mid cap (costs and behaviour differ)")
def tier1(ind):
    return np.repeat((np.asarray(ind.panel.tier) == 1)[None, :], len(ind.dates), 0)


@feature("tier2", status="champion", group="tier", basis="size tier: small cap")
def tier2(ind):
    return np.repeat((np.asarray(ind.panel.tier) == 2)[None, :], len(ind.dates), 0)


@feature("n_signals", status="champion", group="count", basis="how many of the 24 setups fired together")
def n_signals(ind):
    n = np.zeros(ind.C.shape, np.float32)
    for s in SIGNAL_NAMES:
        n += signal_frame(ind, s).to_numpy(bool)
    return n


# ---- new candidates, each with a research basis ----------------------------------------------------
def _ret(ind, n):
    return np.log(ind.C / ind.C.shift(n))


def _spy_ret(ind, n):
    return ind.broadcast(np.log(ind.spy / ind.spy.shift(n)))


@feature("rs_spy_3m", basis="Relative strength vs the market (Jegadeesh & Titman 1993; O'Neil's RS line): 3 months")
def rs_spy_3m(ind):
    return _ret(ind, 63) - _spy_ret(ind, 63)


@feature("rs_spy_6m", basis="Relative strength vs the market, 6 months (Jegadeesh & Titman 1993)")
def rs_spy_6m(ind):
    return _ret(ind, 126) - _spy_ret(ind, 126)


@feature("rs_spy_12m", basis="Relative strength vs the market, 12 months (Asness, Moskowitz & Pedersen 2013)")
def rs_spy_12m(ind):
    return _ret(ind, 252) - _spy_ret(ind, 252)


@feature("dist_high52", basis="Closeness to the 52-week high close (George & Hwang 2004): anchoring")
def dist_high52(ind):
    return np.log(ind.C / ind.maxc252)


@feature("pead_gap", basis=("Post-earnings drift proxy (Bernard & Thomas 1989; Chan, Jegadeesh & Lakonishok 1996): "
                            "+1 after a 4%+ gap up on 2x volume in the last 20 days, -1 after such a gap down"))
def pead_gap(ind):
    up = ((ind.gap >= 0.04) & (ind.rvol >= 2)).astype(float)
    dn = ((ind.gap <= -0.04) & (ind.rvol >= 2)).astype(float)
    return up.rolling(20, min_periods=1).max() - dn.rolling(20, min_periods=1).max()


@feature("vol_scaled_mom", basis="12-1 month momentum divided by its volatility (Barroso & Santa-Clara 2015; Moskowitz, Ooi & Pedersen 2012)")
def vol_scaled_mom(ind):
    lr = np.log(ind.C / ind.C.shift(1))
    vol = lr.rolling(252, min_periods=200).std() * np.sqrt(252)
    return ind.r121 / vol.replace(0, np.nan)


@feature("turnover_chg", basis="Change in trading activity: 20-day vs 1-year average volume (Gervais, Kaniel & Mingelgrin 2001)")
def turnover_chg(ind):
    return np.log(ind.V.rolling(20, min_periods=20).mean() / ind.V.rolling(252, min_periods=200).mean())


@feature("rev5", basis="Short-term reversal: 5-day return minus the market's, not sector-adjusted (Jegadeesh 1990; Lehmann 1990)")
def rev5(ind):
    return _ret(ind, 5) - _spy_ret(ind, 5)


@feature("up_streak", basis="Consecutive up closes, capped at 10 (streaks: Gilovich, Vallone & Tversky 1985; return continuation after runs)")
def up_streak(ind):
    up = (ind.C.diff() > 0).to_numpy()
    out = np.zeros(up.shape, np.float32)
    for t in range(1, up.shape[0]):
        out[t] = np.where(up[t], np.minimum(out[t - 1] + 1, 10), 0)
    return out


@feature("clv10", basis="Close location value averaged over 10 days: where closes sit in their daily ranges (accumulation; Chaikin)")
def clv10(ind):
    rng = (ind.H - ind.L).replace(0, np.nan)
    clv = ((ind.C - ind.L) - (ind.H - ind.C)) / rng
    return clv.rolling(10, min_periods=8).mean()


@feature("max_ret_21", basis="Largest daily return in the last month: lottery-like stocks underperform (Bali, Cakici & Whitelaw 2011)")
def max_ret_21(ind):
    return (ind.C / ind.C.shift(1) - 1).rolling(21, min_periods=15).max()

