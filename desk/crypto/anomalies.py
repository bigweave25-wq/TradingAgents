"""Part 2: flags hours when volume or funding is far outside its own recent normal.

"Normal" is always measured on earlier hours only. A flag is something to look at, not a reason to trade.
"""

import numpy as np
import pandas as pd

from .store import Store


def surprise(x: pd.Series, window: int) -> pd.Series:
    """How many typical wobbles each value sits from the middle of the `window` values before it."""
    past = x.shift(1).rolling(window, min_periods=window // 2)
    middle = past.median()
    wobble = (past.quantile(0.75) - past.quantile(0.25)) / 1.349
    return (x - middle) / wobble.where(wobble > 0)


def find(bars: pd.DataFrame, rates: pd.DataFrame, limit: float = 4.0) -> pd.DataFrame:
    out = []
    volume = bars["volume"].where(bars["real"] & (bars["volume"] > 0))
    z = surprise(np.log(volume), 30 * 24)
    move = bars["close"].pct_change() * 100
    for ts in z.index[z > limit]:
        out.append((int(ts), "volume", float(z[ts]), f"price moved {move[ts]:+.1f}% that hour"))
    if len(rates):
        f = rates.set_index("ts")["rate"]
        days = (f.index[-1] - f.index[0]) / 86_400_000
        per_90_days = max(30, int(len(f) / max(days, 1) * 90))
        zf = surprise(f, per_90_days)
        for ts in zf.index[zf.abs() > limit]:
            lean = "buyers are paying a lot to stay in" if zf[ts] > 0 else "sellers are paying a lot to stay in"
            out.append((int(ts), "funding", float(zf[ts]), lean))
    return pd.DataFrame(out, columns=["ts", "kind", "z", "detail"])


def update(store: Store, config: dict) -> int:
    total = 0
    for symbol in config["symbols"]:
        bars = store.bars(symbol)
        if bars.empty:
            continue
        found = find(bars, store.funding(symbol))
        if len(found):
            found.insert(0, "symbol", symbol)
            store._upsert("anomalies", found)
        total += len(found)
    return total
