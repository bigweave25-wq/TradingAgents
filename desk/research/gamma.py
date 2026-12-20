"""Gamma exposure and options flow, tested on paper with Unusual Whales history.

Research only. Two questions, both after the signal is public (no look-ahead):

1. Gamma (index funds). Does dealer gamma exposure (GEX) on day D tell anything about day D+1: how much the
   fund moves, which way it moves, and does it add anything beyond plain recent volatility (the free stand-in)?
   And as a sizing dial: holding SPY at half size when GEX is negative, against the same dial driven by recent
   volatility alone.
2. Options flow (large stocks). Does the day's lean of the options tape (bullish vs bearish premium, or call vs
   put premium) tell anything about the next 1 and 5 days, across stocks, and as a filter on the desk's base
   long entries?

Data: Unusual Whales' read-only API (GET only, one host), key from UNUSUAL_WHALES_API_KEY in a request header and
nowhere else. Its rows stay in memory for the run; the log shows counts, averages and ranges only: no ticker, no
price, no date of a trade, no raw value from the feed (licensed data; this repository is public).

Timing rules: a greek-exposure row dated D is treated as known only after D's close, and a daily options-volume
row dated D as known after D's close. So every outcome starts at D's close. That is stricter than needed for the
gamma row (published near D's open) and never lets a row see its own outcome.
"""

from __future__ import annotations

import json
import os
import time
import urllib.error
import urllib.parse
import urllib.request
from typing import Callable

import numpy as np
import pandas as pd

from . import common as cm

HOST = "api.unusualwhales.com"
INDEX = ("SPY", "QQQ", "IWM")
# Large, very liquid optionable US stocks (today's names, so the list has a survivor tilt; said in the report).
STOCKS = (
    "AAPL MSFT NVDA AMZN GOOGL META TSLA AVGO AMD NFLX JPM BAC WFC GS MS XOM CVX UNH LLY JNJ PFE MRK ABBV PG KO PEP "
    "WMT COST HD LOW MA V PYPL ORCL CRM ADBE INTC MU QCOM TXN CSCO IBM BA CAT GE DIS NKE SBUX UBER PLTR COIN"
).split()


class PlanError(SystemExit):
    """The feed refused the key or the endpoint (plan or permission). Ends the run with a plain message."""


class Client:
    """GET-only client for one host. The key goes in the Authorization header and nowhere else; an error carries
    the HTTP status and never the response body."""

    def __init__(self, key: str, opener: Callable[..., object] | None = None,
                 sleep: Callable[[float], None] = time.sleep, pace: float = 0.6) -> None:
        if not key:
            raise PlanError("::error::UNUSUAL_WHALES_API_KEY must be set as a repository secret for the gamma task.")
        self._headers = {"Authorization": f"Bearer {key}", "Accept": "application/json"}
        self._open = opener or urllib.request.urlopen
        self._sleep = sleep
        self._pace = pace
        self.requests = 0

    @classmethod
    def from_env(cls, **kw) -> "Client":
        return cls(os.environ.get("UNUSUAL_WHALES_API_KEY", "").strip(), **kw)

    def get(self, path: str, params: dict[str, str] | None = None) -> list[dict]:
        url = f"https://{HOST}{path}" + ("?" + urllib.parse.urlencode(params) if params else "")
        if urllib.parse.urlparse(url).hostname != HOST:
            raise PlanError("refusing a request to another host")
        last = 0
        for attempt in range(5):
            self._sleep(self._pace)
            self.requests += 1
            req = urllib.request.Request(url, headers=self._headers, method="GET")
            try:
                with self._open(req, timeout=60) as res:  # type: ignore[call-arg]
                    body = json.loads(res.read().decode("utf-8"))
                data = body.get("data", body) if isinstance(body, dict) else body
                return data if isinstance(data, list) else [data] if isinstance(data, dict) else []
            except urllib.error.HTTPError as e:
                last = e.code
                if e.code in (401, 402, 403):
                    raise PlanError(f"::error::Unusual Whales refused the request (HTTP {e.code}): the key is wrong, "
                                    "or the plan does not include the API or this data.") from None
                if e.code in (429, 500, 502, 503, 504):
                    self._sleep(min(60.0, 2.0 ** (attempt + 2)))
                    continue
                raise SystemExit(f"Unusual Whales request failed (HTTP {e.code})") from None
            except (urllib.error.URLError, TimeoutError, OSError, json.JSONDecodeError):
                last = -1
                self._sleep(min(30.0, 2.0 ** (attempt + 1)))
        raise SystemExit(f"Unusual Whales request failed after retries (last status {last})")


def _num(x) -> float:
    try:
        return float(x)
    except (TypeError, ValueError):
        return float("nan")


def _day(x) -> pd.Timestamp | None:
    try:
        return pd.Timestamp(str(x)[:10])
    except (ValueError, TypeError):
        return None


def greek_exposure(cli: Client, ticker: str, timeframe: str = "1Y") -> pd.DataFrame:
    """Daily net dealer gamma: call gamma minus the size of put gamma (the feed's sign for puts is not relied
    on). Indexed by date, oldest first."""
    rows = cli.get(f"/api/stock/{urllib.parse.quote(ticker)}/greek-exposure", {"timeframe": timeframe})
    out = {}
    for r in rows:
        d = _day(r.get("date"))
        c, p = _num(r.get("call_gamma", r.get("call_gex"))), _num(r.get("put_gamma", r.get("put_gex")))
        if d is not None and np.isfinite(c) and np.isfinite(p):
            out[d] = c - abs(p)
    return pd.DataFrame({"gex": pd.Series(out, dtype=float)}).sort_index()


FLOW_FIELDS = (
    ("bullish_premium", "bearish_premium", "bullish premium share"),
    ("call_premium", "put_premium", "call premium share"),
    ("call_volume", "put_volume", "call volume share"),
)


def flow_share(rows: list[dict]) -> tuple[pd.Series, str]:
    """Daily share of the bullish side of the options tape, from whichever pair of fields the feed gives, in
    order of preference. (series indexed by date, label); empty with label "" when no pair is there."""
    keys = set().union(*(r.keys() for r in rows)) if rows else set()
    for a, b, label in FLOW_FIELDS:
        if a in keys and b in keys:
            out = {}
            for r in rows:
                d = _day(r.get("date"))
                x, y = _num(r.get(a)), abs(_num(r.get(b)))
                if d is not None and np.isfinite(x) and np.isfinite(y) and x + y > 0:
                    out[d] = x / (x + y)
            return pd.Series(out, dtype=float).sort_index(), label
    return pd.Series(dtype=float), ""


def options_volume(cli: Client, ticker: str, limit: int = 500) -> list[dict]:
    return cli.get(f"/api/stock/{urllib.parse.quote(ticker)}/options-volume", {"limit": str(limit)})


# ---------------------------------------------------------------- analysis (pure, tested on synthetic data)

def _spearman(a: pd.Series, b: pd.Series) -> float:
    d = pd.concat([a, b], axis=1).dropna()
    return float(d.iloc[:, 0].rank().corr(d.iloc[:, 1].rank())) if len(d) > 10 else float("nan")


def gamma_frame(C: pd.Series, H: pd.Series, L: pd.Series, gex: pd.Series) -> pd.DataFrame:
    """One row per day D with gamma known: trailing 20-day volatility up to D, and outcomes from D's close."""
    r = C.pct_change()
    df = pd.DataFrame(index=C.index)
    df["gex"] = gex.reindex(C.index)
    df["rv20"] = r.rolling(20).std() * np.sqrt(252) * 100
    df["next_abs"] = r.shift(-1).abs() * 100
    df["next_range"] = ((H.shift(-1) - L.shift(-1)) / C) * 100
    df["next_ret"] = r.shift(-1) * 100
    df["next5_ret"] = (C.shift(-5) / C - 1) * 100
    df["next5_vol"] = pd.concat([r.shift(-k) for k in range(1, 6)], axis=1).std(axis=1) * np.sqrt(252) * 100
    return df.dropna(subset=["gex", "rv20", "next_range", "next_ret"])


def gamma_lines(label: str, df: pd.DataFrame, split: str) -> list[str]:
    out = [f"\n{label}: {len(df)} days with gamma known"]
    if len(df) < 40:
        return out + ["  too few days to say anything"]
    neg = df.gex < 0
    hi_vol = df.rv20 > df.rv20.median()
    out.append(f"  days in negative gamma: {int(neg.sum())} ({neg.mean() * 100:.0f}%)")
    out.append("  next day after ...            days  abs move  range  5-day vol  next-day ret  5-day ret")
    for name, m in (("negative gamma", neg), ("positive gamma", ~neg)):
        d = df[m]
        if len(d):
            out.append(f"  {name:28s} {len(d):5d}  {d.next_abs.mean():6.2f}%  {d.next_range.mean():5.2f}%"
                       f"  {d.next5_vol.mean():7.1f}%  {d.next_ret.mean():+9.3f}%  {d.next5_ret.mean():+7.2f}%")
    out.append("  same, split by recent volatility (is gamma just volatility?):")
    for vname, vm in (("calm half", ~hi_vol), ("rough half", hi_vol)):
        for gname, gm in (("neg gamma", neg), ("pos gamma", ~neg)):
            d = df[vm & gm]
            if len(d) >= 5:
                out.append(f"    {vname:10s} {gname:10s} {len(d):5d} days  next-day range {d.next_range.mean():5.2f}%"
                           f"  next-day ret {d.next_ret.mean():+7.3f}%")
            else:
                out.append(f"    {vname:10s} {gname:10s} {len(d):5d} days  (too few)")
    rank_all = _spearman(df.gex, df.next_range)
    resid = df.next_range - np.poly1d(np.polyfit(df.rv20, df.next_range, 1))(df.rv20)
    rank_ctrl = _spearman(df.gex, resid)
    rank_ret = _spearman(df.gex, df.next_ret)
    out.append(f"  rank link, gamma vs next-day range: {rank_all:+.2f} raw, {rank_ctrl:+.2f} after recent volatility")
    out.append(f"  rank link, gamma vs next-day return: {rank_ret:+.2f}")
    late = df.index >= pd.Timestamp(split)
    for hname, hm in (("dev half", ~late), ("held-out half", late)):
        d = df[hm]
        if len(d) >= 20 and (d.gex < 0).any() and (d.gex >= 0).any():
            gap = d.next_range[d.gex < 0].mean() - d.next_range[d.gex >= 0].mean()
            out.append(f"  {hname:14s} {len(d):4d} days: next-day range, negative minus positive gamma {gap:+.2f} pts;"
                       f" rank link after volatility {_spearman(d.gex, resid[hm]):+.2f}")
        else:
            out.append(f"  {hname:14s} {len(d):4d} days: not enough of both kinds of day")
    return out


def dial_lines(df: pd.DataFrame, cost: float = 0.0005) -> list[str]:
    """SPY held at full size, or at half size on days after negative gamma, or after high recent volatility
    (above its own running median), or after either. Cost is paid on each change of size."""
    if len(df) < 60:
        return ["\nSIZING DIAL: too few days"]
    r = df.next_ret / 100
    run_med = df.rv20.expanding(20).median().shift(1)
    dials = {
        "always full size": pd.Series(1.0, index=df.index),
        "half size after negative gamma": np.where(df.gex < 0, 0.5, 1.0),
        "half size after high volatility (free)": np.where(df.rv20 > run_med, 0.5, 1.0),
        "half size after either": np.where((df.gex < 0) | (df.rv20 > run_med), 0.5, 1.0),
    }
    out = ["\nSIZING DIAL ON SPY (return of the next day, by the size chosen at the close):"]
    for name, w in dials.items():
        w = pd.Series(np.asarray(w, dtype=float), index=df.index)
        net = w * r - w.diff().abs().fillna(0) * cost
        out.append(cm.perf_line(name, net))
    return out


def flow_frame(C: pd.DataFrame, shares: dict[str, pd.Series]) -> pd.DataFrame:
    """One row per stock and day D with a flow share known: the share, its 5-day average, its deviation from
    the stock's own 60-day average, the daily quintile of that deviation, and returns from D's close."""
    rows = []
    for s, sh in shares.items():
        if s not in C or sh.empty:
            continue
        c = C[s]
        x = sh.reindex(c.index)
        dev = x.rolling(5, min_periods=3).mean() - x.rolling(60, min_periods=30).mean().shift(5)
        d = pd.DataFrame({"s": s, "share": x, "dev": dev,
                          "r1": (c.shift(-1) / c - 1) * 100, "r5": (c.shift(-5) / c - 1) * 100})
        rows.append(d.dropna(subset=["share", "dev", "r1"]))
    if not rows:
        return pd.DataFrame(columns=["s", "share", "dev", "r1", "r5", "q", "date", "month"])
    df = pd.concat(rows)
    df["date"] = df.index
    df["month"] = pd.to_datetime(df.date).dt.to_period("M").astype(str)
    df["q"] = df.groupby("date")["dev"].transform(
        lambda v: pd.qcut(v.rank(method="first"), 5, labels=False) if v.notna().sum() >= 10 else np.nan)
    return df.reset_index(drop=True)


def flow_lines(df: pd.DataFrame, label: str, split: str) -> list[str]:
    out = [f"\nOPTIONS FLOW ACROSS STOCKS ({label}, 5-day lean against the stock's own normal):"]
    d = df.dropna(subset=["q"])
    if len(d) < 200:
        return out + [f"  {len(d)} stock-days: too few to say anything"]
    out.append(f"  {d.s.nunique()} stocks, {len(d)} stock-days")
    out.append("  quintile (1 = most bearish lean, 5 = most bullish)   next day   next 5 days")
    for q in range(5):
        x = d[d.q == q]
        out.append(f"    {q + 1}  ({len(x):5d} stock-days)                           {x.r1.mean():+6.3f}%   {x.r5.mean():+6.2f}%")
    ends = d[d.q.isin([0, 4])].copy()
    # The 5-day test keeps every fifth trading day only, so no two 5-day windows overlap.
    days = sorted(d.date.unique())
    every5 = set(days[::5])
    for col, name in (("r1", "next day"), ("r5", "next 5 days")):
        e = ends if col == "r1" else ends[ends.date.isin(every5)]
        e = e.dropna(subset=[col]).rename(columns={col: "pct"})
        g, lo, hi = cm.month_gap(e, (e.q == 4).to_numpy(), col="pct")
        late = pd.to_datetime(e.date) >= pd.Timestamp(split)
        parts = []
        for hm in (~late, late):
            x = e[hm]
            if (x.q == 4).sum() >= 20 and (x.q == 0).sum() >= 20:
                parts.append(f"{x.pct[x.q == 4].mean() - x.pct[x.q == 0].mean():+.3f}")
            else:
                parts.append("n/a")
        out.append(f"  most bullish minus most bearish, {name}: {g:+.3f} pts (95% range {lo:+.3f} to {hi:+.3f});"
                   f" dev half {parts[0]}, held-out half {parts[1]}")
    out.append("  (the 5-day line uses every fifth day only, so its windows do not overlap)")
    return out


def filter_lines(w: cm.Wide, df: pd.DataFrame) -> list[str]:
    """The desk's base long entries (research.common.base_events) inside the flow window, split by whether the
    stock's options lean was bullish against its own normal at the entry day's close."""
    ev = cm.base_events(w)
    if ev.empty or df.empty:
        return ["\nFLOW AS A FILTER ON BASE ENTRIES: no entries in the flow window"]
    lean = df.set_index(["date", "s"]).dev
    keys = list(zip(w.idx[ev.i.to_numpy()], ev.s))
    ev["dev"] = [lean.get(k, np.nan) for k in keys]
    ev = ev.dropna(subset=["dev"])
    out = ["\nFLOW AS A FILTER ON BASE ENTRIES (close above the 20-day high; bullish lean = above its own normal):"]
    if ev.empty:
        return out + ["  no entries in the flow window"]
    for name, g in ev.groupby("exit"):
        m = (g.dev > 0).to_numpy()
        gap, lo, hi = cm.month_gap(g, m)
        out.append(f"  {name:12s} {len(g):4d} entries, {int(m.sum())} with a bullish lean: avg {g.pct[m].mean():+.2f}% vs"
                   f" {g.pct[~m].mean():+.2f}%, gap {gap:+.2f} pts (95% range {lo:+.2f} to {hi:+.2f})")
    return out


# ---------------------------------------------------------------- the run

def run(end: str, feed: str, timeframe: str = "1Y", names: int = 50) -> list[str]:
    """Reads the feed and the bars, then returns the report lines (aggregates only)."""
    from intraday.alpaca import Client as AlpacaClient

    cli = Client.from_env()
    stocks = list(STOCKS[:names])
    gex = {}
    for t in INDEX:
        g = greek_exposure(cli, t, timeframe)
        if len(g):
            gex[t] = g.gex
    shares, labels = {}, {}
    for s in stocks:
        sh, label = flow_share(options_volume(cli, s, 500))
        if label:
            shares[s], labels[s] = sh, label
    print(f"feed read: gamma history for {len(gex)} of {len(INDEX)} index funds, options flow for {len(shares)} of"
          f" {len(stocks)} stocks; {cli.requests} requests", flush=True)
    if not gex and not shares:
        raise SystemExit("::error::Unusual Whales returned no usable rows (no gamma fields, no premium or volume fields).")
    first = min([s.index.min() for s in gex.values()] + [s.index.min() for s in shares.values()])
    last = max([s.index.max() for s in gex.values()] + [s.index.max() for s in shares.values()])
    # Bars start 15 months before the feed does: room for the 200-day average and the 60-day flow normal.
    bars_start = (first - pd.Timedelta(days=460)).date().isoformat()
    split = (first + (last - first) / 2).date().isoformat()
    alp = AlpacaClient.from_env(feed, pace=0.35)
    raw = cm.fetch_daily(alp, list(INDEX) + stocks, bars_start, end)
    w = cm.to_wide(raw, min_rows=250)
    print(f"daily bars for {w.C.shape[1]} symbols over {len(w.idx)} days (feed {alp.feed}); feed window"
          f" {(last - first).days} days; dev half then held-out half, split at its midpoint", flush=True)
    lines = [f"GAMMA EXPOSURE AND OPTIONS FLOW (Unusual Whales, {timeframe} of history)",
             "Every outcome starts at the close of the day the number is known. Aggregates only."]
    for t, g in gex.items():
        if t in w.C:
            lines += gamma_lines(f"{t} GAMMA", gamma_frame(w.C[t], w.H[t], w.L[t], g), split)
    if "SPY" in gex and "SPY" in w.C:
        lines += dial_lines(gamma_frame(w.C["SPY"], w.H["SPY"], w.L["SPY"], gex["SPY"]))
    if shares:
        used = sorted(set(labels.values()))
        df = flow_frame(w.C, shares)
        lines += flow_lines(df, " / ".join(used), split)
        lines += filter_lines(w.subset([s for s in w.C.columns if s in shares or s == "SPY"]), df)
    lines += ["", "Read with care: one or two years is short; the stock list is today's large names (survivor tilt);",
              "costs are included in the sizing dial only. Nothing here changes the desk."]
    return lines
