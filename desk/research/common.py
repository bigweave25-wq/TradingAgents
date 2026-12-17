"""Shared pieces of the market research: settings, daily bars, a base set of long entries, plain statistics.

Research only. Everything here works on daily bars held in memory for one run; nothing is written to disk.
"""

from __future__ import annotations

import os
import re
from dataclasses import dataclass
from datetime import date, timedelta
from pathlib import Path

import numpy as np
import pandas as pd

HERE = Path(__file__).parent
UNIVERSE = HERE.parent / "intraday" / "universe.txt"  # tickers only
SLIP, COMM = 0.0005, 0.00007  # 5 bps slippage and 0.7 bps commission each way
SECTOR_ETFS = {"SPY", "QQQ", "IWM", "DIA", "GLD", "SLV", "TLT", "IEF", "SHY", "UNG", "USO", "XLE", "XLK", "XLF",
               "XLV", "XLY", "XLP", "XLI", "XLU", "HYG", "SMH", "XBI", "MDY", "VTI", "VOO", "IVV", "EEM", "EFA",
               "LQD", "AGG", "BND", "VXX", "UVXY", "SQQQ", "TQQQ", "SPXL", "SPXS", "SOXL", "SOXS", "TNA", "TZA",
               "UPRO", "SDS", "SSO", "QLD", "ARKK"}


def env_date(name: str, default: str) -> str:
    v = os.environ.get(name, "") or default
    if not re.fullmatch(r"\d{4}-\d{2}-\d{2}", v):
        raise SystemExit(f"{name} must be YYYY-MM-DD")
    try:
        date.fromisoformat(v)
    except ValueError:
        raise SystemExit(f"{name} must be a real date") from None
    return v


def env_num(name: str, default: float, lo: float, hi: float) -> float:
    try:
        v = float(os.environ.get(name, "") or default)
    except ValueError:
        raise SystemExit(f"{name} must be a number") from None
    if not lo <= v <= hi:
        raise SystemExit(f"{name} must be between {lo} and {hi}")
    return v


def yesterday() -> str:
    return (date.today() - timedelta(days=1)).isoformat()


def recent_quarters(end: str, n: int = 4) -> list[tuple[int, int]]:
    """The `n` calendar quarters before the one `end` falls in, oldest first: [(year, quarter)]."""
    y, q = int(end[:4]), (int(end[5:7]) - 1) // 3 + 1
    out = []
    for _ in range(n):
        q -= 1
        if q == 0:
            y, q = y - 1, 4
        out.append((y, q))
    return out[::-1]


def universe(limit: int = 100000) -> list[str]:
    names = [x.strip().upper() for x in UNIVERSE.read_text().split() if x.strip()]
    return [s for s in names if re.fullmatch(r"[A-Z]{1,5}(\.[A-Z])?", s)][:limit]


@dataclass
class Wide:
    """Daily bars, one DataFrame per field, rows = trading days of SPY, columns = symbols."""

    O: pd.DataFrame
    H: pd.DataFrame
    L: pd.DataFrame
    C: pd.DataFrame
    V: pd.DataFrame

    @property
    def idx(self) -> pd.DatetimeIndex:
        return self.C.index

    def subset(self, cols: list[str]) -> "Wide":
        return Wide(*(f[cols] for f in (self.O, self.H, self.L, self.C, self.V)))


def to_wide(raw: dict[str, list[dict]], ref: str = "SPY", min_rows: int = 300) -> Wide:
    """Bars as the market data host returns them ({symbol: [{t,o,h,l,c,v}]}) into aligned frames."""
    if ref not in raw or not raw[ref]:
        raise SystemExit(f"no bars for {ref}")
    idx = pd.to_datetime([r["t"][:10] for r in raw[ref]])
    idx = idx[~idx.duplicated()]
    cols: dict[str, dict[str, pd.Series]] = {k: {} for k in "ohlcv"}
    for s, rows in raw.items():
        if len(rows) < min_rows:
            continue
        d = pd.DataFrame(rows)
        d.index = pd.to_datetime(d["t"].str[:10])
        d = d[~d.index.duplicated()]
        for k in "ohlcv":
            cols[k][s] = d[k].astype(float).reindex(idx)
    frames = [pd.DataFrame(cols[k]) for k in "ohlcv"]
    return Wide(*frames)


def fetch_daily(client, symbols: list[str], start: str, end: str, batch: int = 100) -> dict[str, list[dict]]:
    out: dict[str, list[dict]] = {}
    for i in range(0, len(symbols), batch):
        got = client.bars(symbols[i : i + batch], "1Day", f"{start}T00:00:00Z", f"{end}T23:59:59Z")
        out.update({s: rows for s, rows in got.items() if rows})
        if (i // batch) % 3 == 0:
            print(f"daily bars: {min(i + batch, len(symbols))}/{len(symbols)} symbols", flush=True)
    return out


# ---------------------------------------------------------------- base entries: a close above the prior 20-day high

def _atr(w: Wide) -> pd.DataFrame:
    pc = w.C.shift(1)
    tr = np.maximum(w.H - w.L, np.maximum((w.H - pc).abs(), (w.L - pc).abs()))
    return tr.rolling(14).mean()


EXITS = {
    # name: stop in ATR, optional trail in ATR, hold days, optional half target in R and rest target in R
    "current-like": dict(stop=2.0, half_R=2.0, tgt_R=4.0, days=8),
    "day-20": dict(stop=2.0, days=20),
    "wide-trail": dict(stop=3.0, trail=4.0, days=60),
}


def simulate(o, h, l, c, i: int, a: float, p: dict) -> tuple[float, int, int, bool] | None:
    """One long trade from a signal at the close of day i: enter at the open of i+1. Stops before targets.
    Returns (net %, days held, index of the exit day, data_ended). If the bars stop (a delisting or a halt) the
    trade is closed at the last close seen, which is where the data ends."""
    e = i + 1
    if e >= len(o) or not np.isfinite(o[e]) or not np.isfinite(a) or a <= 0:
        return None
    ep = o[e] * (1 + SLIP)
    risk = p["stop"] * a
    stop = ep - risk
    if stop <= 0:
        return None
    half = ep + p["half_R"] * risk if "half_R" in p else None
    tgt = ep + p["tgt_R"] * risk if "tgt_R" in p else None
    half_done, got, w, hc = False, 0.0, 1.0, c[e]
    last = min(e + p["days"] - 1, len(o) - 1)
    end, ended = e, False
    for d in range(e, last + 1):
        if not (np.isfinite(l[d]) and np.isfinite(c[d])):
            ended = True
            break
        end = d
        if l[d] <= stop:
            px = min(o[d], stop) if d > e else stop
            got += w * (px * (1 - SLIP) - ep)
            w = 0.0
            break
        if half is not None and not half_done and h[d] >= half:
            px = max(o[d], half) if d > e else half
            got += 0.5 * (px * (1 - SLIP) - ep)
            w, half_done = 0.5, True
        if tgt is not None and half_done and h[d] >= tgt:
            px = max(o[d], tgt) if d > e else tgt
            got += w * (px * (1 - SLIP) - ep)
            w = 0.0
            break
        hc = max(hc, c[d])
        if p.get("trail"):
            stop = max(stop, hc - p["trail"] * a)
    if w > 0:
        lastc = c[end] if np.isfinite(c[end]) else ep
        got += w * (lastc * (1 - SLIP) - ep)
    got -= 2 * COMM * ep
    return got / ep * 100, end - e + 1, end, ended


def liquid_mask(w: Wide, min_dollar: float = 10e6, min_price: float = 5.0) -> pd.DataFrame:
    """Stocks (not index or sector funds) with $10M+ traded a day on average and a $5+ price, per day."""
    ok = ((w.C * w.V).rolling(20).mean() >= min_dollar) & (w.C >= min_price)
    etf = [s in SECTOR_ETFS for s in w.C.columns]
    ok.loc[:, etf] = False
    return ok


def base_events(w: Wide, exits: dict | None = None, spacing: int = 20, first: int = 260,
                min_dollar: float = 10e6, min_price: float = 5.0) -> pd.DataFrame:
    """Entries: close above the prior 20-day high, above the 200-day average, $10M+ a day, $5+. At least
    `spacing` days between two signals of one stock. One row per entry and exit rule."""
    exits = exits or EXITS
    sma200 = w.C.rolling(200).mean()
    dv = (w.C * w.V).rolling(20).mean()
    sig = (w.C > w.H.shift(1).rolling(20).max()) & (w.C > sma200) & (dv >= min_dollar) & (w.C >= min_price)
    atr = _atr(w)
    rows = []
    for s in w.C.columns:
        m = sig[s].to_numpy()
        if s in SECTOR_ETFS or not m.any():
            continue
        o, h, l, c, a = (x[s].to_numpy(dtype=float) for x in (w.O, w.H, w.L, w.C, atr))
        last = -999
        for i in np.flatnonzero(m):
            if i < first or i - last < spacing:
                continue
            last = int(i)
            for name, p in exits.items():
                r = simulate(o, h, l, c, int(i), a[i], p)
                if r:
                    rows.append((int(i), s, name, r[0], r[1], r[3]))
    df = pd.DataFrame(rows, columns=["i", "s", "exit", "pct", "days", "ended"])
    df["date"] = w.idx.values[np.minimum(df.i.to_numpy() + 1, len(w.idx) - 1)] if len(df) else pd.NaT
    df["month"] = pd.to_datetime(df.date).dt.to_period("M").astype(str) if len(df) else ""
    return df


# ---------------------------------------------------------------- statistics

def t_stat(x: pd.Series) -> float:
    x = x.dropna()
    return float(x.mean() / (x.std(ddof=1) / np.sqrt(len(x)))) if len(x) > 2 and x.std(ddof=1) > 0 else float("nan")


def month_gap(df: pd.DataFrame, mask: np.ndarray, col: str = "pct", n: int = 1000, seed: int = 7):
    """(mean pass - mean fail, 95% low, 95% high) resampling whole months."""
    d = df.assign(_m=np.asarray(mask, dtype=bool))
    a = d[d._m].groupby("month")[col].agg(["sum", "count"])
    b = d[~d._m].groupby("month")[col].agg(["sum", "count"])
    months = sorted(set(d.month))
    if len(months) < 3 or a.empty or b.empty:
        return float("nan"), float("nan"), float("nan")
    A = a.reindex(months).fillna(0).to_numpy()
    B = b.reindex(months).fillna(0).to_numpy()
    point = A[:, 0].sum() / A[:, 1].sum() - B[:, 0].sum() / B[:, 1].sum()
    rng = np.random.default_rng(seed)
    ix = rng.integers(0, len(months), (n, len(months)))
    na, nb = A[ix, 1].sum(axis=1), B[ix, 1].sum(axis=1)
    ok = (na > 0) & (nb > 0)
    gap = A[ix, 0].sum(axis=1)[ok] / na[ok] - B[ix, 0].sum(axis=1)[ok] / nb[ok]
    return float(point), float(np.percentile(gap, 2.5)), float(np.percentile(gap, 97.5))


def split_stats(df: pd.DataFrame, split: str, col: str = "pct") -> dict:
    late = pd.to_datetime(df.date) >= pd.Timestamp(split)
    return dict(n=len(df), mean=float(df[col].mean()) if len(df) else float("nan"),
                win=float((df[col] > 0).mean() * 100) if len(df) else float("nan"), t=t_stat(df[col]),
                n_dev=int((~late).sum()), dev=float(df[col][~late].mean()) if (~late).any() else float("nan"),
                n_held=int(late.sum()), held=float(df[col][late].mean()) if late.any() else float("nan"))


def perf(x: pd.Series) -> dict:
    x = x.dropna()
    if len(x) < 30:
        return dict(cagr=float("nan"), vol=float("nan"), sharpe=float("nan"), dd=float("nan"))
    eq = (1 + x).cumprod()
    sd = x.std()
    return dict(cagr=float(eq.iloc[-1] ** (252 / len(x)) - 1) * 100, vol=float(sd * np.sqrt(252)) * 100,
                sharpe=float(x.mean() / sd * np.sqrt(252)) if sd > 0 else float("nan"),
                dd=float((eq / eq.cummax() - 1).min()) * 100)


def perf_line(label: str, x: pd.Series) -> str:
    p = perf(x)
    return (f"  {label:44s} CAGR {p['cagr']:+6.1f}%  vol {p['vol']:5.1f}%  Sharpe {p['sharpe']:+5.2f}"
            f"  max drawdown {p['dd']:6.1f}%")


def excess_ci(a: pd.Series, b: pd.Series, n: int = 1000, seed: int = 5) -> tuple[float, float, float]:
    """Mean daily excess of a over b, per year, with a 95% range resampling whole months."""
    d = (a - b.reindex(a.index)).dropna()
    if len(d) < 60:
        return float("nan"), float("nan"), float("nan")
    g = d.groupby(d.index.to_period("M")).agg(["sum", "count"])
    s, c = g["sum"].to_numpy(), g["count"].to_numpy()
    rng = np.random.default_rng(seed)
    ix = rng.integers(0, len(g), (n, len(g)))
    m = s[ix].sum(axis=1) / c[ix].sum(axis=1) * 252 * 100
    return float(d.mean() * 252 * 100), float(np.percentile(m, 2.5)), float(np.percentile(m, 97.5))


def month_end_index(idx: pd.DatetimeIndex) -> list[int]:
    s = pd.Series(np.arange(len(idx)), index=idx)
    return [int(v) for v in s.groupby(idx.to_period("M")).max().to_numpy()]


def run_sleeve(C: pd.DataFrame, picks: dict[int, list[str]], cost: float = 0.0005) -> pd.Series:
    """Daily return of a long-only equal-weight sleeve. `picks[i]` is decided with data up to the close of day
    i and held from day i+1 until the next decision day. Cash (no picks) earns nothing. `cost` is paid on the
    traded fraction at each change."""
    r = C.pct_change().fillna(0.0).to_numpy(dtype=float)
    cols = {s: j for j, s in enumerate(C.columns)}
    n = len(C)
    out = np.zeros(n)
    prev = np.zeros(len(cols))
    days = sorted(picks)
    for k, i in enumerate(days):
        j = days[k + 1] if k + 1 < len(days) else n - 1
        w = np.zeros(len(cols))
        names = [s for s in picks[i] if s in cols]
        if names:
            for s in names:
                w[cols[s]] = 1.0 / len(names)
        turn = np.abs(w - prev).sum()
        if i + 1 < n:
            out[i + 1] -= turn * cost
        if j > i:
            seg = r[i + 1 : j + 1]
            out[i + 1 : j + 1] += seg @ w
        prev = w
    return pd.Series(out, index=C.index)
