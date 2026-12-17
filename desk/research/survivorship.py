"""Survivorship bias: the same tests with delisted and bankrupt stocks added back to the stock list.

The stock list the desk tests on is today's: every company in it survived. This lists the stocks Alpaca marks
inactive (delisted, merged away, bankrupt), reads their daily bars from the same market data host, and reruns
two key tests on survivors only and on survivors plus the dead: the base long entries, and a monthly
momentum sleeve. A trade or a holding whose bars end is closed at the last close seen. Read only.
"""

from __future__ import annotations

import json
import re
import urllib.error
import urllib.request

import numpy as np
import pandas as pd

from . import common as cm

HOSTS = ("paper-api.alpaca.markets", "api.alpaca.markets")


def inactive_symbols(key_id: str, secret: str, opener=urllib.request.urlopen) -> tuple[list[str], str]:
    """US stocks Alpaca lists as inactive, and which host answered. GET only; a key never leaves a header."""
    headers = {"APCA-API-KEY-ID": key_id, "APCA-API-SECRET-KEY": secret, "accept": "application/json"}
    last = 0
    for host in HOSTS:
        url = f"https://{host}/v2/assets?status=inactive&asset_class=us_equity"
        try:
            with opener(urllib.request.Request(url, headers=headers, method="GET"), timeout=120) as res:
                data = json.loads(res.read().decode())
        except urllib.error.HTTPError as e:
            last = e.code
            continue
        except (urllib.error.URLError, TimeoutError, OSError, json.JSONDecodeError):
            last = -1
            continue
        syms = sorted({a["symbol"].upper() for a in data if re.fullmatch(r"[A-Z]{1,5}", a.get("symbol", "").upper())})
        return syms, host
    raise SystemExit(f"could not list inactive assets (last status {last})")


def momentum_picks(w: cm.Wide, days: list[int], top: int = 20) -> dict[int, list[str]]:
    """Monthly: the `top` liquid stocks above their 200-day average with the best 126-day return."""
    sma = w.C.rolling(200).mean()
    ret = w.C / w.C.shift(126) - 1
    liq = cm.liquid_mask(w)
    names = np.array(w.C.columns)
    out = {}
    for k in days:
        ok = (liq.iloc[k] & (w.C.iloc[k] > sma.iloc[k])).to_numpy()
        r = ret.iloc[k].to_numpy()
        cand = np.flatnonzero(ok & np.isfinite(r))
        out[k] = list(names[cand[np.argsort(-r[cand], kind="stable")][:top]])
    return out


def compare(alive: cm.Wide, both: cm.Wide, split: str) -> list[str]:
    lines = [f"\nSTOCKS: {alive.C.shape[1]} survivors, {both.C.shape[1] - alive.C.shape[1]} added dead stocks"]
    lines.append("BASE LONG ENTRIES, net % per trade after costs (dev | held-out); 'ended' = the bars stopped while in the trade")
    lines.append(f"  {'exit rule':14s} {'universe':20s} {'n':>6s} {'mean%':>7s} {'win%':>6s} {'t':>6s} | {'dev%':>6s} {'held%':>7s} {'ended':>6s}")
    evs = {"survivors only": cm.base_events(alive), "with dead stocks": cm.base_events(both)}
    for ex in cm.EXITS:
        for lab, ev in evs.items():
            sub = ev[ev.exit == ex]
            st = cm.split_stats(sub, split)
            lines.append(f"  {ex:14s} {lab:20s} {st['n']:6d} {st['mean']:+7.2f} {st['win']:6.1f} {st['t']:+6.1f} |"
                         f" {st['dev']:+6.2f} {st['held']:+7.2f} {int(sub.ended.sum()):6d}")
    me = [k for k in cm.month_end_index(alive.idx) if k >= 260]
    lines.append("\nMOMENTUM SLEEVE (monthly, top 20 by 126-day return, liquid, above the 200-day; equal weight; 5 bps per unit traded)")
    rets = {"survivors only": cm.run_sleeve(alive.C, momentum_picks(alive, me)),
            "with dead stocks": cm.run_sleeve(both.C, momentum_picks(both, me))}
    spy = alive.C["SPY"].pct_change().fillna(0)
    for lab, lo_, hi_ in (("DEV", None, pd.Timestamp(split) - pd.Timedelta(days=1)), ("HELD-OUT", pd.Timestamp(split), None)):
        lines.append(f" {lab}")
        for k, r in rets.items():
            r = r.loc[lo_:hi_]
            lines.append(cm.perf_line(k, r[r.index >= alive.idx[260]]))
        s2 = spy.loc[lo_:hi_]
        lines.append(cm.perf_line("SPY", s2[s2.index >= alive.idx[260]]))
    return lines
