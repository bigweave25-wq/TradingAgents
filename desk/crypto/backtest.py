"""Part 5: replays a rule over the past and charges it for every trade.

- A decision made at the end of one hour fills at the open of the next hour that really traded.
- Buying pays the price plus slippage plus the fee. Selling gets the price minus slippage minus the fee.
- Long only, one position a coin, no borrowed money.
"""

from dataclasses import dataclass

import numpy as np
import pandas as pd

DAY = 86_400_000


@dataclass
class Result:
    trades: pd.DataFrame  # entry_ts, exit_ts, entry, exit, net, gross, open_at_end
    hourly: pd.Series  # the sleeve's growth factor each hour, costs included
    held: pd.Series


def run(bars: pd.DataFrame, want: pd.Series, fee: float, slip: float, delay: int = 0) -> Result:
    """`want` is the rule's answer at the end of each hour. `delay` adds extra hours of slowness, for stress tests."""
    asked = want.astype(bool).shift(1 + delay, fill_value=False)
    # In an hour without trades nothing fills: the position stays as it was until trading resumes.
    held = asked.where(bars["real"]).ffill().fillna(False).astype(bool)
    before = held.shift(1, fill_value=False)
    o, c = bars["open"].to_numpy(), bars["close"].to_numpy()
    prev = np.concatenate([[o[0]], c[:-1]])
    pay, get = 1 / ((1 + slip) * (1 + fee)), (1 - slip) * (1 - fee)
    h, b = held.to_numpy(), before.to_numpy()
    grow = np.ones(len(bars))
    grow = np.where(h & b, c / prev, grow)
    grow = np.where(h & ~b, c / o * pay, grow)
    grow = np.where(~h & b, o / prev * get, grow)
    ts = bars.index.to_numpy()
    start, stop = np.flatnonzero(h & ~b), np.flatnonzero(~h & b)
    entry, leave = o[start], o[stop]
    exit_ts, open_at_end = ts[stop], np.zeros(len(start), dtype=bool)
    if len(stop) < len(start):
        # Still holding when the data ends: sold at the last close, with costs, and marked as such.
        leave, exit_ts = np.append(leave, c[-1]), np.append(exit_ts, ts[-1])
        open_at_end[-1] = True
        grow[-1] *= get
    trades = pd.DataFrame(
        {
            "entry_ts": ts[start],
            "exit_ts": exit_ts,
            "entry": entry,
            "exit": leave,
            "gross": leave / entry - 1 if len(start) else [],
            "net": leave * get * pay / entry - 1 if len(start) else [],
            "open_at_end": open_at_end,
        }
    )
    return Result(trades, pd.Series(grow, index=bars.index), held)


def by_day(hourly: pd.Series) -> pd.Series:
    """Daily returns from hourly growth factors."""
    return hourly.groupby(hourly.index // DAY).prod() - 1


def portfolio(sleeves: dict[str, pd.Series]) -> pd.Series:
    """Equal money in every coin that has data that day, evened out daily (without charging for the evening out)."""
    return pd.concat(sleeves, axis=1).mean(axis=1).sort_index()


def stats(days: pd.Series) -> dict:
    if days.empty:
        return {"totalPct": 0.0, "yearlyPct": 0.0, "sharpe": 0.0, "maxDrawdownPct": 0.0, "days": 0}
    curve = (1 + days).cumprod()
    peak = np.maximum(curve.cummax(), 1.0)
    sd = days.std()
    return {
        "totalPct": round(float(curve.iloc[-1] - 1) * 100, 2),
        "yearlyPct": round(float(curve.iloc[-1] ** (365 / len(days)) - 1) * 100, 2),
        "sharpe": round(float(days.mean() / sd * 365**0.5), 3) if sd > 0 else 0.0,
        "maxDrawdownPct": round(float((curve / peak - 1).min() * 100), 2),
        "days": len(days),
    }


def trade_stats(trades: pd.DataFrame) -> dict:
    if trades.empty:
        return {"trades": 0}
    n = trades["net"]
    lost = -n[n < 0].sum()
    return {
        "trades": len(n),
        "winRatePct": round(float((n > 0).mean() * 100), 1),
        "avgNetPct": round(float(n.mean() * 100), 4),
        "avgGrossPct": round(float(trades["gross"].mean() * 100), 4),
        "profitFactor": round(float(n[n > 0].sum() / lost), 3) if lost > 0 else None,
        "avgHoldHours": round(float((trades["exit_ts"] - trades["entry_ts"]).mean() / 3_600_000), 1),
    }
