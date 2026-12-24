"""Part 4: the trading ideas, written as exact rules.

Every rule answers one question at the end of each finished hour: hold this coin or not? The answer uses that
hour and earlier ones only. The backtest acts on it at the next hour's open.

S0 is the attached buy-the-drop snippet. H1 to H5 were written down before any backtest was run. Each lists the
nearby settings the desk tries by itself: they show whether a result depends on one lucky number, and each one
counts as another try against the pass mark.
"""

from collections.abc import Callable
from dataclasses import dataclass, field

import numpy as np
import pandas as pd

HOUR = 3_600_000
DAY_HOURS = 24


@dataclass(frozen=True)
class Idea:
    id: str
    name: str
    why: str
    entry: str
    exit: str
    params: dict
    variants: list[dict]
    rule: Callable[[pd.DataFrame, dict], pd.Series]
    symbols: str = "all"
    tags: list[str] = field(default_factory=list)


def hold_after(signal: pd.Series, hours: int) -> pd.Series:
    """Hold for a fixed number of hours after a signal. A new signal during a hold is ignored, so one fall is
    never counted as several trades."""
    out = np.zeros(len(signal), dtype=bool)
    free_from = 0
    for i in np.flatnonzero(signal.to_numpy()):
        if i >= free_from:
            out[i : i + hours] = True
            # The exit fills at the open of hour i+hours+1, so the next entry can be decided at that hour's end.
            free_from = i + hours + 1
    return pd.Series(out, index=signal.index)


def daily(bars: pd.DataFrame) -> pd.DataFrame:
    """UTC days, finished ones only, indexed by the last hour of the day (when they become known)."""
    day = bars.index // (DAY_HOURS * HOUR)
    g = bars.groupby(day)
    out = pd.DataFrame({"high": g["high"].max(), "low": g["low"].min(), "close": g["close"].last(), "n": g.size()})
    out = out[out["n"] == DAY_HOURS]
    out.index = out.index * DAY_HOURS * HOUR + (DAY_HOURS - 1) * HOUR
    return out


def on_hours(day_values: pd.Series, bars: pd.DataFrame) -> pd.Series:
    return day_values.astype(float).reindex(bars.index).ffill().fillna(0) > 0


def drop(bars: pd.DataFrame, p: dict) -> pd.Series:
    return hold_after(bars["close"].pct_change() < -p["dropPct"] / 100, p["hold"])


def trend(bars: pd.DataFrame, p: dict) -> pd.Series:
    d = daily(bars)
    return on_hours(d["close"] > d["close"].rolling(p["days"]).mean(), bars)


def breakout(bars: pd.DataFrame, p: dict) -> pd.Series:
    d = daily(bars)
    top, bottom = d["high"].rolling(p["enter"]).max().shift(1), d["low"].rolling(p["exit"]).min().shift(1)
    state = pd.Series(np.nan, index=d.index)
    state[d["close"] < bottom] = 0.0
    state[d["close"] > top] = 1.0
    return on_hours(state.ffill().fillna(0), bars)


def panic(bars: pd.DataFrame, p: dict) -> pd.Series:
    normal = bars["volume"].rolling(168).mean().shift(1)
    signal = (bars["close"].pct_change() <= -p["dropPct"] / 100) & (bars["volume"] >= p["volume"] * normal) & (normal > 0)
    return hold_after(signal, p["hold"])


def funding(bars: pd.DataFrame, p: dict) -> pd.Series:
    """Needs a `funding` column: the average rate of the last 3 days, as known at the end of the hour."""
    f = bars["funding"]
    floor = f.rolling(90 * 24, min_periods=90 * 24).quantile(p["pct"] / 100).shift(1)
    return hold_after(f.notna() & (f < floor), p["hold"])


def clock(bars: pd.DataFrame, p: dict) -> pd.Series:
    hour = (bars.index // HOUR) % 24
    return hold_after(pd.Series(hour == (p["hour"] - 1) % 24, index=bars.index), p["hold"])


def with_funding(bars: pd.DataFrame, rates: pd.DataFrame) -> pd.DataFrame:
    """Adds the 3-day average funding rate. A rate counts only from the end of the hour after its timestamp."""
    if rates.empty:
        return bars.assign(funding=np.nan)
    hourly = rates.set_index("ts")["rate"]
    hourly.index = (hourly.index // HOUR) * HOUR + HOUR
    hourly = hourly.groupby(level=0).mean().reindex(bars.index)
    known = hourly.rolling(72, min_periods=1).mean()
    # No rate for 24 hours means the feed stopped, and an old average must not keep trading.
    fresh = hourly.notna().rolling(24, min_periods=1).max() > 0
    return bars.assign(funding=known.where(fresh))


IDEAS = [
    Idea(
        "S0",
        "Buy a 2% hourly drop (attached snippet)",
        "A sharp fall can overshoot when people are forced to sell, and then bounce.",
        "The hour closes more than 2% below the hour before. Buy at the next hour's open.",
        "Sell 4 hours later, at the open.",
        {"dropPct": 2.0, "hold": 4},
        [{"dropPct": 1.5, "hold": 4}, {"dropPct": 3.0, "hold": 4}, {"dropPct": 2.0, "hold": 2}, {"dropPct": 2.0, "hold": 8}],
        drop,
    ),
    Idea(
        "H1",
        "Follow the trend",
        "Crypto has no earnings to anchor its price, so buyers tend to chase what is already rising, and moves run on.",
        "The UTC day closes above its 100-day average. Buy at the next hour's open.",
        "The day closes at or below its 100-day average.",
        {"days": 100},
        [{"days": 50}, {"days": 75}, {"days": 150}, {"days": 200}],
        trend,
    ),
    Idea(
        "H2",
        "Buy a 20-day breakout",
        "A new high draws attention and forces short sellers to buy back, which can start a longer run.",
        "The day closes above the highest price of the 20 days before it.",
        "The day closes below the lowest price of the 10 days before it.",
        {"enter": 20, "exit": 10},
        [{"enter": 10, "exit": 5}, {"enter": 30, "exit": 15}, {"enter": 55, "exit": 20}, {"enter": 20, "exit": 20}],
        breakout,
    ),
    Idea(
        "H3",
        "Buy a panic on heavy volume",
        "A big fall on very heavy volume often means forced selling. Once it runs out, the price can recover.",
        "The hour falls 3% or more on at least 3 times the past week's average hourly volume.",
        "Sell 24 hours later, at the open.",
        {"dropPct": 3.0, "volume": 3.0, "hold": 24},
        [
            {"dropPct": 2.0, "volume": 3.0, "hold": 24},
            {"dropPct": 4.0, "volume": 3.0, "hold": 24},
            {"dropPct": 3.0, "volume": 5.0, "hold": 24},
            {"dropPct": 3.0, "volume": 3.0, "hold": 12},
            {"dropPct": 3.0, "volume": 3.0, "hold": 48},
        ],
        panic,
    ),
    Idea(
        "H4",
        "Buy when traders pay to bet against it",
        "Very low funding means the futures crowd is leaning short. If the price turns, they must buy back.",
        "The 3-day average funding rate is under the lowest 5% of its past 90 days.",
        "Sell 72 hours later, at the open.",
        {"pct": 5.0, "hold": 72},
        [{"pct": 2.5, "hold": 72}, {"pct": 10.0, "hold": 72}, {"pct": 5.0, "hold": 24}, {"pct": 5.0, "hold": 168}],
        funding,
        symbols="funding",
    ),
    Idea(
        "H5",
        "Hold only from 21:00 to 23:00 UTC",
        "Studies have reported that Bitcoin rose most late in the UTC day, after US stock markets close.",
        "Buy at the 21:00 UTC open, every day.",
        "Sell at the 23:00 UTC open.",
        {"hour": 21, "hold": 2},
        [{"hour": 20, "hold": 2}, {"hour": 22, "hold": 2}, {"hour": 21, "hold": 1}, {"hour": 21, "hold": 4}],
        clock,
    ),
]
BY_ID = {i.id: i for i in IDEAS}


def label(params: dict) -> str:
    return ", ".join(f"{k} {v:g}" for k, v in params.items())
