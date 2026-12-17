"""Smart money from 13F filings: what the biggest funds hold and add, as it was public on each day.

A 13F covers a quarter end but is filed up to 45 days later. Everything here is dated by FILING date, and a
filing only counts from the trading day after it was filed, so no signal knows anything the market did not.
The signals are tested as a filter on a base set of long entries and as a monthly long-only sleeve, after
costs, dev half against held-out half. Research only: no orders, no desk state.
"""

from __future__ import annotations

import json
import time
import urllib.request
from typing import Callable

import numpy as np
import pandas as pd

from . import common as cm
from .edgar import Client, EdgarError, list_filings, norm_name, pad_cik, parse_form_idx, parse_infotable, pick_infotable

# Large hedge funds and active investment firms, matched by the start of the name on EDGAR (the run prints
# how many matched). Passive index managers are left out: their holdings are the index, not a view.
FUNDS = [
    "BERKSHIRE HATHAWAY", "BRIDGEWATER ASSOCIATES", "RENAISSANCE TECHNOLOGIES", "CITADEL ADVISORS", "TWO SIGMA INVESTMENTS",
    "D E SHAW", "TIGER GLOBAL MANAGEMENT", "COATUE MANAGEMENT", "PERSHING SQUARE CAPITAL", "THIRD POINT",
    "APPALOOSA", "VIKING GLOBAL INVESTORS", "LONE PINE CAPITAL", "SOROS FUND MANAGEMENT", "ELLIOTT INVESTMENT MANAGEMENT",
    "BAUPOST GROUP", "GREENLIGHT CAPITAL", "DUQUESNE FAMILY OFFICE", "MILLENNIUM MANAGEMENT", "POINT72 ASSET MANAGEMENT",
    "AQR CAPITAL MANAGEMENT", "MARSHALL WACE", "CAPITAL RESEARCH GLOBAL INVESTORS", "FMR LLC", "WELLINGTON MANAGEMENT",
    "T ROWE PRICE", "BAILLIE GIFFORD", "ARTISAN PARTNERS", "ICAHN CARL C", "SCION ASSET MANAGEMENT", "TIGER MANAGEMENT",
    "JANA PARTNERS", "STARBOARD VALUE", "TRIAN FUND MANAGEMENT", "VALUEACT", "LANSDOWNE PARTNERS", "MAVERICK CAPITAL",
    "DRIEHAUS CAPITAL", "JENNISON ASSOCIATES", "DODGE & COX", "FIRST EAGLE", "HARRIS ASSOCIATES", "MARKEL", "LOEWS CORP",
    "DAILY JOURNAL", "WEDGEWOOD PARTNERS", "AKRE CAPITAL", "POLEN CAPITAL", "SEQUOIA", "PRIMECAP MANAGEMENT",
]


def resolve_funds(cli: Client, quarters: list[tuple[int, int]], names: list[str]) -> dict[str, int]:
    """{fund name: cik}: the CIK with the most 13F-HR filings in the given quarterly indexes whose name starts so."""
    hits: dict[str, dict[int, int]] = {n: {} for n in names}
    for y, q in quarters:
        try:
            rows = parse_form_idx(cli.get(f"https://www.sec.gov/Archives/edgar/full-index/{y}/QTR{q}/form.idx"))
        except EdgarError as e:
            print(f"form index {y} Q{q}: {e}", flush=True)
            continue
        for r in rows:
            nm = norm_name(r["name"])
            for f in names:
                if nm.startswith(norm_name(f)):
                    hits[f][r["cik"]] = hits[f].get(r["cik"], 0) + 1
    return {f: max(c, key=c.get) for f, c in hits.items() if c}


def load_filings(cli: Client, funds: dict[str, int], since: str, max_filings: int = 100000) -> list[dict]:
    """Every 13F-HR of the funds filed on or after `since`, with its stock holdings: [{fund, filed, report, hold}]
    where hold = {cusip: (shares, value)}."""
    out: list[dict] = []
    bad = 0
    for fund, cik in funds.items():
        try:
            sub = cli.json(f"https://data.sec.gov/submissions/CIK{pad_cik(cik)}.json")
            fl = list_filings(sub, ("13F-HR",), since, older=lambda n: cli.json(f"https://data.sec.gov/submissions/{n}"))
        except EdgarError as e:
            print(f"  fund {len(out)}: submissions failed ({e})", flush=True)
            continue
        for f in fl:
            if len(out) >= max_filings:
                return out
            base = f"https://www.sec.gov/Archives/edgar/data/{cik}/{f['acc'].replace('-', '')}"
            try:
                name = pick_infotable(cli.json(base + "/index.json"))
                rows = parse_infotable(cli.get(f"{base}/{name}")) if name else []
            except EdgarError:
                rows = []
            if not rows:
                bad += 1
                continue
            hold: dict[str, tuple[float, float]] = {}
            for r in rows:
                s, v = hold.get(r["cusip"], (0.0, 0.0))
                hold[r["cusip"]] = (s + r["shares"], v + r["value"])
            out.append(dict(fund=fund, filed=f["filed"], report=f["report"], hold=hold))
        print(f"filings read: {len(out)} ({bad} without a readable table)", flush=True)
    return out


OPENFIGI = "https://api.openfigi.com/v3/mapping"


def _post(url: str, body: list[dict]) -> list[dict]:
    req = urllib.request.Request(url, data=json.dumps(body).encode(), method="POST",
                                 headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=60) as res:
        return json.loads(res.read().decode())


def map_cusips(cusips: list[str], post: Callable[[str, list[dict]], list[dict]] = _post,
               sleep: Callable[[float], None] = time.sleep, pace: float = 2.6, per_req: int = 10) -> dict[str, str]:
    """CUSIP to US ticker with OpenFIGI's free mapping (25 requests a minute without a key, 10 CUSIPs each)."""
    out: dict[str, str] = {}
    for i in range(0, len(cusips), per_req):
        chunk = cusips[i : i + per_req]
        body = [dict(idType="ID_CUSIP", idValue=c, exchCode="US") for c in chunk]
        for attempt in range(4):
            sleep(pace)
            try:
                res = post(OPENFIGI, body)
                break
            except Exception:
                sleep(15.0 * (attempt + 1))
        else:
            continue
        for c, r in zip(chunk, res):
            data = r.get("data") or []
            pick = next((d for d in data if d.get("securityType2") == "Common Stock"), data[0] if data else None)
            if pick and pick.get("ticker"):
                out[c] = pick["ticker"].upper()
        if (i // per_req) % 50 == 0:
            print(f"cusips mapped: {min(i + per_req, len(cusips))}/{len(cusips)}", flush=True)
    return out


def build_signals(filings: list[dict], cusip_sym: dict[str, str], idx: pd.DatetimeIndex, symbols: list[str],
                  add_ratio: float = 1.25) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """(count, wsum, adds) arrays of shape (days, symbols), as known at the CLOSE of each day:
    count = funds holding the stock in their latest filing filed before that day; wsum = the sum of the funds'
    portfolio weights in it; adds = funds whose latest filing is new in it or raised the shares by `add_ratio`.
    A filing counts from the first trading day AFTER its filing date."""
    T = len(idx)
    col = {s: j for j, s in enumerate(symbols)}
    count, wsum, adds = (np.zeros((T, len(symbols))) for _ in range(3))
    by_fund: dict[str, list[dict]] = {}
    for f in filings:
        by_fund.setdefault(f["fund"], []).append(f)
    for fl in by_fund.values():
        fl.sort(key=lambda f: f["filed"])
        starts = [int(idx.searchsorted(pd.Timestamp(f["filed"]), side="right")) for f in fl]
        for k, f in enumerate(fl):
            a = starts[k]
            b = starts[k + 1] if k + 1 < len(fl) else T
            if a >= T or a >= b:
                continue
            total = sum(v for _, v in f["hold"].values()) or 1.0
            prev = fl[k - 1]["hold"] if k else None
            for cusip, (shares, value) in f["hold"].items():
                j = col.get(cusip_sym.get(cusip, ""))
                if j is None:
                    continue
                count[a:b, j] += 1
                wsum[a:b, j] += value / total
                if prev is not None:
                    before = prev.get(cusip, (0.0, 0.0))[0]
                    if before == 0 or shares >= add_ratio * before:
                        adds[a:b, j] += 1
    return count, wsum, adds


def analyze(w: cm.Wide, count: np.ndarray, wsum: np.ndarray, adds: np.ndarray, split: str, top: int = 30) -> list[str]:
    lines: list[str] = []
    cols = {s: j for j, s in enumerate(w.C.columns)}
    # ---- (a) a filter on a base set of long entries
    ev = cm.base_events(w)
    lines.append(f"\nBASE ENTRIES: {ev.groupby('exit').size().to_dict()} (close above the prior 20-day high, above the 200-day, $10M+ a day)")
    lines.append("SMART-MONEY FILTER ON THE ENTRIES (net % per trade after costs; gap = pass minus fail, 95% range by month blocks)")
    lines.append(f"  {'exit rule / filter':44s} {'pass n':>7s} {'pass%':>7s} {'fail%':>7s} {'gap [95%]':>20s} | {'dev gap':>8s} {'held gap':>9s}")
    j = ev.s.map(cols).to_numpy()
    i = ev.i.to_numpy()
    sets = {
        "held by 3+ of the funds": count[i, j] >= 3,
        "held by 6+ of the funds": count[i, j] >= 6,
        "a fund added to it (new or +25%)": adds[i, j] >= 1,
        "2+ funds added to it": adds[i, j] >= 2,
    }
    late = (pd.to_datetime(ev.date) >= pd.Timestamp(split)).to_numpy()
    for ex, sub in ev.groupby("exit"):
        ix = sub.index.to_numpy()
        for nm, m in sets.items():
            mm = m[ix]
            if mm.sum() < 30 or (~mm).sum() < 30:
                lines.append(f"  {ex + ' / ' + nm:44s} too few trades on one side")
                continue
            g, lo, hi = cm.month_gap(sub, mm)
            d = cm.month_gap(sub[~late[ix]], mm[~late[ix]])[0]
            h = cm.month_gap(sub[late[ix]], mm[late[ix]])[0]
            lines.append(f"  {ex + ' / ' + nm:44s} {mm.sum():7d} {sub.pct[mm].mean():+7.2f} {sub.pct[~mm].mean():+7.2f}"
                         f" {g:+7.2f} [{lo:+6.2f},{hi:+6.2f}] | {d:+8.2f} {h:+9.2f}")
    # ---- (b) a monthly long-only sleeve
    liquid = cm.liquid_mask(w)
    me = [k for k in cm.month_end_index(w.idx) if k >= 260]
    picks: dict[str, dict[int, list[str]]] = {"smart-money weight (top %d)" % top: {}, "most funds holding (top %d)" % top: {},
                                              "most adds (top %d)" % top: {}, "all liquid stocks, equal weight": {}}
    names = list(w.C.columns)
    for k in me:
        ok = liquid.iloc[k].to_numpy()
        cand = np.flatnonzero(ok)
        picks["all liquid stocks, equal weight"][k] = [names[x] for x in cand]
        for label, score, floor in (("smart-money weight (top %d)" % top, wsum[k], count[k]),
                                    ("most funds holding (top %d)" % top, count[k], count[k]),
                                    ("most adds (top %d)" % top, adds[k] + wsum[k] * 1e-3, adds[k])):
            c2 = cand[floor[cand] >= (1 if label.startswith("most adds") else 2)]
            order = c2[np.argsort(-score[c2], kind="stable")][:top]
            picks[label][k] = [names[x] for x in order]
    rets = {k: cm.run_sleeve(w.C, v) for k, v in picks.items()}
    spy = w.C["SPY"].pct_change().fillna(0) if "SPY" in w.C else None
    lines.append("\nMONTHLY LONG-ONLY SLEEVES (equal weight, 5 bps per unit traded)")
    for lab, lo_, hi_ in (("DEV", None, pd.Timestamp(split) - pd.Timedelta(days=1)), ("HELD-OUT", pd.Timestamp(split), None)):
        lines.append(f" {lab}")
        base = rets["all liquid stocks, equal weight"].loc[lo_:hi_]
        for k, r in rets.items():
            r = r.loc[lo_:hi_]
            r = r[r.index >= w.idx[260]]
            lines.append(cm.perf_line(k, r))
            if k != "all liquid stocks, equal weight":
                e, a, b = cm.excess_ci(r, base)
                lines.append(f"{'':46s}excess vs all liquid {e:+5.1f}%/yr [{a:+5.1f},{b:+5.1f}]")
        if spy is not None:
            lines.append(cm.perf_line("SPY", spy.loc[lo_:hi_][spy.loc[lo_:hi_].index >= w.idx[260]]))
    return lines
