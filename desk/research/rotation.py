"""The monthly sector rotation with bonds and gold, tested once on past prices against SPY.

ROTATION.md fixed the rules, the pass mark and the quit rule before this file existed; the numbers below are
copied from it and a test holds them there. Nothing is an input: a second version is a new idea.

Research only. Reads monthly prices (Alpha Vantage's free monthly series, one GET per fund) into memory and
returns aggregates. The key is only ever put in the request: errors never carry the address or the response.
"""

from __future__ import annotations

import json
import os
import re
import time
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass

import numpy as np
import pandas as pd

SECTORS = ("XLK", "XLF", "XLV", "XLE", "XLI", "XLY", "XLP", "XLU", "XLB", "XLRE", "XLC")
BOND, GOLD, SPY = "IEF", "GLD", "SPY"
FUNDS = (*SECTORS, BOND, GOLD)
TOP, LOOKBACK = 3, 12
SLOT, BASE, CAP = 0.25, 0.125, 0.25  # a sector pick; bonds and gold each; the most bonds or gold may hold
COST = 0.0010  # of every buy and every sell
FIRST, LAST = "2004-12", "2026-11"  # months held
SECOND_HALF, LEFT_OUT = "2016-01", 2022
PROVEN = 3.6
# Funds that began inside the window, with their launch month. The price service leaves that part month out.
BEGAN = {GOLD: "2004-11", "XLRE": "2015-10", "XLC": "2018-06"}

HOST = "www.alphavantage.co"


class DataError(Exception):
    """Prices that are missing or don't add up. The message never holds a key, an address or a price."""


# ---------------------------------------------------------------- prices

def parse_monthly(text: str, symbol: str) -> pd.DataFrame:
    """One fund's months: raw open and close, dividend-and-split-adjusted close, dividends paid."""
    try:
        rows = json.loads(text).get("Monthly Adjusted Time Series")
        if not rows:
            raise DataError(f"{symbol}: no prices came back (a limit, a key or an unknown fund)")
        names = {"open": "1. open", "close": "4. close", "adj": "5. adjusted close", "div": "7. dividend amount"}
        d = pd.DataFrame({k: {day: float(r[n]) for day, r in rows.items()} for k, n in names.items()})
    except (ValueError, KeyError, TypeError, AttributeError):
        raise DataError(f"{symbol}: the answer could not be read") from None
    d.index = pd.PeriodIndex(d.index.str[:7], freq="M")
    if d.index.has_duplicates:
        raise DataError(f"{symbol}: a month appears twice")
    return d.sort_index()


def fetch(symbol: str, key: str, opener=urllib.request.urlopen, sleep=time.sleep) -> pd.DataFrame:
    url = f"https://{HOST}/query?" + urllib.parse.urlencode(
        dict(function="TIME_SERIES_MONTHLY_ADJUSTED", symbol=symbol, apikey=key))
    for attempt in range(3):
        sleep(1.5 + 15 * attempt)  # the free key allows one call a second and 25 a day
        try:
            with opener(urllib.request.Request(url), timeout=60) as r:
                return parse_monthly(r.read().decode(), symbol)
        except (urllib.error.URLError, TimeoutError, ConnectionError, UnicodeDecodeError):
            continue  # from None below: the original error can hold the address, and so the key
    raise DataError(f"{symbol}: the price service did not answer")


@dataclass
class Prices:
    """Rows are months, columns funds. `ret` is close to close; `gap` is the last close to the first open."""

    ret: pd.DataFrame
    gap: pd.DataFrame
    adj: pd.DataFrame


def from_first_open(d: pd.DataFrame) -> pd.DataFrame:
    """Puts the first open in place of the launch month's close, which the service leaves out, so the fund's
    first full month runs from its open to its close. Any launch month in `d` must already be cut."""
    a = d.iloc[0]
    base = dict(open=a.open, close=a.open, adj=a.adj * a.open / (a.close + a["div"]), div=0.0)
    return pd.concat([pd.DataFrame(base, index=d.index[:1] - 1), d])


def build(raw: dict[str, pd.DataFrame]) -> Prices:
    """Aligns the funds and stops, rather than guess, when a month is missing or the figures disagree."""
    months = pd.period_range(pd.Period(FIRST, "M") - LOOKBACK - 1, LAST, freq="M")
    ret, gap, adj = {}, {}, {}
    for s in (*FUNDS, SPY):
        if s not in raw:
            raise DataError(f"{s}: not read")
        d = raw[s].reindex(months[months > BEGAN[s]] if s in BEGAN else months)
        bad = ~np.isfinite(d.to_numpy(dtype=float)).all(axis=1) | (d[["open", "close", "adj"]] <= 0).any(axis=1)
        if bad.any():
            raise DataError(f"{s}: a month is missing or empty ({bad.sum()} in all, the first is {d.index[bad][0]})")
        if s in BEGAN:
            d = from_first_open(d)
        r = d.adj / d.adj.shift(1) - 1
        # Adjusted and raw prices must tell the same story: they may differ only by a whole-number split.
        ratio = ((1 + r) * d.close.shift(1) / (d.close + d["div"])).dropna()
        split = np.where(ratio >= 1, ratio.round(), 1 / (1 / ratio).round())
        if (np.abs(ratio / split - 1) > 0.015).any():
            raise DataError(f"{s}: adjusted and raw prices disagree")
        # The bond fund pays monthly and goes ex-dividend at the first open, so its payout belongs to the old
        # holder. A sector fund pays later in the month.
        g = (d.open + (d["div"] if s == BOND else 0)) / d.close.shift(1) - 1
        if (g.abs() > 0.15).any():
            raise DataError(f"{s}: a month opens too far from the last close")
        ret[s], gap[s], adj[s] = r, g, d.adj
    return Prices(*(pd.DataFrame(x).reindex(months) for x in (ret, gap, adj)))


# ---------------------------------------------------------------- the strategy

def target(adj: pd.DataFrame, i: int) -> dict[str, float]:
    """The sizes decided at the close of row i, from prices up to row i only."""
    past = adj.iloc[: i + 1]
    ret = {s: past[s].iloc[-1] / past[s].iloc[-1 - LOOKBACK] - 1 for s in SECTORS}
    known = [s for s in SECTORS if np.isfinite(ret[s])]
    if len(known) < TOP:
        raise DataError("too few sector funds to rank")
    picks = [s for s in sorted(known, key=lambda s: (-ret[s], s))[:TOP] if ret[s] >= 0]
    spare = (TOP - len(picks)) * SLOT
    side = min(CAP, BASE + spare / 2)
    return {**{s: SLOT for s in picks}, BOND: side, GOLD: side}


def rebalance(held: np.ndarray, cash: float, want: np.ndarray, touch: np.ndarray, cost: float):
    """Trades the touched funds to `want` (dollars), sells first. Buys shrink to the cash there is.
    Returns (held, cash, number of trades)."""
    held = held.copy()
    move = np.where(touch, want - held, 0.0)
    move[np.abs(move) < 1e-9] = 0.0
    sells, buys = np.minimum(move, 0), np.maximum(move, 0)
    cash += -sells.sum() * (1 - cost)
    need = buys.sum() * (1 + cost)
    if need > cash:
        buys *= cash / need
    cash -= buys.sum() * (1 + cost)
    return held + sells + buys, max(cash, 0.0), int((sells < 0).sum() + (buys > 0).sum())


def simulate(p: Prices, cost: float = COST) -> tuple[pd.Series, pd.Series]:
    """(monthly return, trades in the month) of the strategy, from FIRST to LAST, starting in cash."""
    cols = list(FUNDS)
    gap, ret = p.gap[cols].to_numpy(dtype=float), p.ret[cols].to_numpy(dtype=float)
    months = p.ret.index
    first = months.get_loc(pd.Period(FIRST, "M"))
    held, cash, before = np.zeros(len(cols)), 1.0, np.zeros(len(cols))
    out, trades = [], []
    for m in range(first, len(months)):
        start = held.sum() + cash
        w = target(p.adj, m - 1)
        now = np.array([w.get(s, 0.0) for s in cols])
        own = held > 0
        held = np.where(own, held * (1 + np.where(own, gap[m], 0)), 0.0)  # last month's holdings, to the open
        touch = np.ones(len(cols), bool) if m == first or months[m].month == 1 else now != before
        held, cash, n = rebalance(held, cash, now * (held.sum() + cash), touch, cost)
        own = held > 0
        held = np.where(own, held * (1 + np.where(own, ret[m], 0)) / (1 + np.where(own, gap[m], 0)), 0.0)
        before = now
        out.append((held.sum() + cash) / start - 1)
        trades.append(n)
    idx = months[first:]
    return pd.Series(out, idx), pd.Series(trades, idx)


# ---------------------------------------------------------------- the verdict

def growth(x: pd.Series) -> float:
    return float((1 + x).prod() - 1)


def yearly(x: pd.Series) -> float:
    return float((1 + growth(x)) ** (12 / len(x)) - 1) * 100


def worst_drop(x: pd.Series) -> float:
    eq = np.concatenate([[1.0], (1 + x).cumprod().to_numpy()])
    return float((eq / np.maximum.accumulate(eq) - 1).min()) * 100


def luck_score(lead: pd.Series) -> float:
    sd = lead.std(ddof=1)
    return float(lead.mean() / (sd / np.sqrt(len(lead)))) if sd > 0 else 0.0


def judge(mine: pd.Series, doubled: pd.Series, spy: pd.Series) -> tuple[str, dict[str, bool], float]:
    late = mine.index >= pd.Period(SECOND_HALF, "M")
    kept = mine.index.year != LEFT_OUT
    ahead = lambda a, m: growth(a[m]) > growth(spy[m])  # noqa: E731
    checks = {
        "ahead of SPY in both halves": ahead(mine, ~late) and ahead(mine, late),
        "ahead of SPY with 2022 left out": ahead(mine, kept),
        "ahead of SPY with costs doubled": growth(doubled) > growth(spy),
        "worst drop smaller than SPY's": worst_drop(mine) > worst_drop(spy),
    }
    score = luck_score(mine - spy)
    if not all(checks.values()):
        return "DROPPED", checks, score
    return ("PROVEN ON HISTORY" if score >= PROVEN else "WORTH PAPER TRADING"), checks, score


def analyze(p: Prices) -> list[str]:
    mine, trades = simulate(p)
    doubled, _ = simulate(p, 2 * COST)
    spy = p.ret[SPY].loc[mine.index]
    verdict, checks, score = judge(mine, doubled, spy)
    late, kept = mine.index >= pd.Period(SECOND_HALF, "M"), mine.index.year != LEFT_OUT

    def line(label: str, a: pd.Series, b: pd.Series) -> str:
        return (f"  {label:28s} strategy {yearly(a):+6.1f}% a year, worst drop {worst_drop(a):6.1f}%"
                f"   SPY {yearly(b):+6.1f}%, {worst_drop(b):6.1f}%")

    return [
        f"MONTHLY SECTOR ROTATION WITH BONDS AND GOLD, {len(mine)} months, after costs (rules: ROTATION.md)",
        line("whole window", mine, spy),
        line("through 2015", mine[~late], spy[~late]),
        line("from 2016", mine[late], spy[late]),
        line("2022 left out", mine[kept], spy[kept]),
        line("costs doubled", doubled, spy),
        f"  trades a year: {trades.sum() / (len(trades) / 12):.0f}",
        "",
        *(f"  [{'pass' if ok else 'FAIL'}] {name}" for name, ok in checks.items()),
        f"  luck score {score:+.2f} (proven needs {PROVEN})",
        "",
        f"VERDICT: {verdict}",
    ]


def run() -> list[str]:
    key = os.environ.get("ALPHAVANTAGE_API_KEY", "").strip()
    if not re.fullmatch(r"\w+", key):
        raise SystemExit("::error::ALPHAVANTAGE_API_KEY must be set as a repository secret for the rotation task.")
    try:
        return analyze(build({s: fetch(s, key) for s in (*FUNDS, SPY)}))
    except DataError as e:
        raise SystemExit(f"::error::No verdict: {e}") from None
