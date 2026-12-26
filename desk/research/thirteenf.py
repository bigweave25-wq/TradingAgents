"""Smart money from 13F filings: what the biggest funds hold and add, as it was public on each day.

A 13F covers a quarter end but is filed up to 45 days later. Everything here is dated by FILING date, and a
filing only counts from the trading day after it was filed, so no signal knows anything the market did not.
The signals are tested as a filter on a base set of long entries and as a monthly long-only sleeve, after
costs, dev half against held-out half. Research only: no orders, no desk state.
"""

from __future__ import annotations

import numpy as np
import pandas as pd

from . import common as cm
from .edgar import (FAILS_PAGE, Client, EdgarError, fails_links, list_filings, norm_name, pad_cik, parse_fails, parse_form_idx,
                    parse_infotable, pick_infotable)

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


def load_tickers(cli: Client, start: str, end: str) -> dict[str, dict[str, tuple[str, str]]]:
    """{CUSIP: {ticker: (first day, last day) seen}} from the SEC's fails-to-deliver files between two dates."""
    links = fails_links(cli.get(FAILS_PAGE))
    want = sorted(k for k in links if start[:7].replace("-", "") <= k[:6] <= end[:7].replace("-", ""))
    seen: dict[str, dict[str, tuple[str, str]]] = {}
    read = 0
    for k in want:
        try:
            rows = parse_fails(cli.raw(links[k]))
        except EdgarError:
            rows = []
        read += bool(rows)
        for day, cusip, sym in rows:
            a, b = seen.setdefault(cusip, {}).get(sym, (day, day))
            seen[cusip][sym] = (min(a, day), max(b, day))
    print(f"CUSIP and ticker files read: {read} of {len(want)}", flush=True)
    if not want or read < 0.95 * len(want):  # a thin list would quietly turn into "not matched"
        raise SystemExit("::error::too few of the SEC's CUSIP and ticker files could be read")
    return seen


def match_cusips(seen: dict[str, dict[str, tuple[str, str]]], symbols: list[str],
                 slack: int = 60) -> tuple[dict[str, str], dict[str, str]]:
    """({CUSIP: ticker}, {ticker: first day its CUSIP was seen}) for today's stock list.

    A CUSIP belongs to the last ticker it was seen under, so a renamed company keeps its history. A ticker's
    earlier CUSIP counts too when it is the same company: the same issuer (first six characters), or the newer
    CUSIP first appeared within `slack` days of the older one's last day. Anything else is a ticker that another
    company used before, and is left out."""
    by_sym: dict[str, list[tuple[str, str, str]]] = {}
    want = set(symbols)
    for cusip, tickers in seen.items():
        sym = max(tickers, key=lambda s: tickers[s][1])
        if sym in want:
            by_sym.setdefault(sym, []).append((max(b for _, b in tickers.values()), min(a for a, _ in tickers.values()), cusip))
    out: dict[str, str] = {}
    since: dict[str, str] = {}
    for sym, rows in by_sym.items():
        rows.sort(reverse=True)
        issuers: set[str] = set()
        for last, first, cusip in rows:
            near = sym in since and abs((pd.Timestamp(last) - pd.Timestamp(since[sym])).days) <= slack
            if issuers and cusip[:6] not in issuers and not near:
                continue
            issuers.add(cusip[:6])
            out[cusip] = sym
            since[sym] = min(first, since.get(sym, first))
    return out, since


def known_days(w: cm.Wide, since: dict[str, str], lag: int = 140) -> np.ndarray:
    """(days, symbols) True where the funds' filings can say whether they hold the stock. False = not matched, and
    a stock that is not matched is never read as "not held". A stock counts from the day its CUSIP was first seen;
    if it already traded well before that (an older CUSIP we could not link), only `lag` days later, once the
    funds' next quarterly filings carry the new CUSIP."""
    out = np.zeros(w.C.shape, dtype=bool)
    for j, s in enumerate(w.C.columns):
        first_bar = w.C[s].first_valid_index()
        if s not in since or first_bar is None:
            continue
        day = pd.Timestamp(since[s])
        if first_bar < day - pd.Timedelta(days=30):
            day += pd.Timedelta(days=lag)
        out[w.idx.searchsorted(day):, j] = True
    return out


def by_symbol(hold: dict[str, tuple[float, float]], cusip_sym: dict[str, str]) -> dict[str, tuple[float, float]]:
    """One filing's holdings per ticker, so a stock with an old and a new CUSIP is one holding, not two."""
    out: dict[str, tuple[float, float]] = {}
    for cusip, (shares, value) in hold.items():
        sym = cusip_sym.get(cusip)
        if sym:
            s, v = out.get(sym, (0.0, 0.0))
            out[sym] = (s + shares, v + value)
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
            prev = by_symbol(fl[k - 1]["hold"], cusip_sym) if k else None
            for sym, (shares, value) in by_symbol(f["hold"], cusip_sym).items():
                j = col.get(sym)
                if j is None:
                    continue
                count[a:b, j] += 1
                wsum[a:b, j] += value / total
                if prev is not None:
                    before = prev.get(sym, (0.0, 0.0))[0]
                    if before == 0 or shares >= add_ratio * before:
                        adds[a:b, j] += 1
    return count, wsum, adds


def against_spy(w: cm.Wide, ev: pd.DataFrame, split: str) -> list[str]:
    """The trades that pass the filter against SPY bought and sold on the same days (SPY without costs)."""
    if "SPY" not in w.C or ev.empty:
        return []
    o, c = w.O["SPY"].to_numpy(), w.C["SPY"].to_numpy()
    spy = (c[ev.i + ev.days] / o[ev.i + 1] - 1) * 100
    lines = ["ENTRIES HELD BY 3+ FUNDS AGAINST SPY OVER THE SAME DAYS (% per trade; 95% range by month blocks)",
             f"  {'exit rule / half':44s} {'n':>7s} {'trade%':>7s} {'SPY%':>7s} {'gap [95%]':>20s}"]
    late = pd.to_datetime(ev.date) >= pd.Timestamp(split)
    for ex in sorted(ev.exit.unique()):
        for lab, m in (("all", ev.exit == ex), ("dev", (ev.exit == ex) & ~late), ("held-out", (ev.exit == ex) & late)):
            t = ev[m]
            if len(t) < 30:
                continue
            both = pd.concat([t, t.assign(pct=spy[m.to_numpy()])], ignore_index=True)
            g, lo, hi = cm.month_gap(both, np.arange(len(both)) < len(t))
            lines.append(f"  {ex + ' / ' + lab:44s} {len(t):7d} {t.pct.mean():+7.2f} {spy[m.to_numpy()].mean():+7.2f} {g:+7.2f} [{lo:+6.2f},{hi:+6.2f}]")
    return lines


def analyze(w: cm.Wide, count: np.ndarray, wsum: np.ndarray, adds: np.ndarray, known: np.ndarray, split: str,
            top: int = 30) -> list[str]:
    lines: list[str] = []
    cols = {s: j for j, s in enumerate(w.C.columns)}
    # ---- (a) a filter on a base set of long entries
    ev = cm.base_events(w)
    lines.append(f"\nBASE ENTRIES: {ev.groupby('exit').size().to_dict()} (close above the prior 20-day high, above the 200-day, $10M+ a day)")
    stocks = [k for k, s in enumerate(w.C.columns) if s not in cm.SECTOR_ETFS]
    gaps = (~known[:, stocks] & w.C.iloc[:, stocks].notna().to_numpy())
    never = int((~known[:, stocks]).all(axis=0).sum())
    lines.append(f"STOCKS NOT MATCHED TO A CUSIP: {never} of {len(stocks)} never, {int(gaps.any(axis=0).sum()) - never} more for part of their history")
    lines.append("SMART-MONEY FILTER ON THE ENTRIES (net % per trade after costs; gap = pass minus fail, 95% range by month blocks;")
    lines.append(" entries in stocks not matched to a CUSIP are on neither side)")
    lines.append(f"  {'exit rule / filter':44s} {'pass n':>7s} {'pass%':>7s} {'fail%':>7s} {'gap [95%]':>20s} | {'dev gap':>8s} {'held gap':>9s}")
    j = ev.s.map(cols).to_numpy()
    i = ev.i.to_numpy()
    sets = {
        "held by 3+ of the funds": count[i, j] >= 3,
        "held by 6+ of the funds": count[i, j] >= 6,
        "a fund added to it (new or +25%)": adds[i, j] >= 1,
        "2+ funds added to it": adds[i, j] >= 2,
    }
    seen = known[i, j]
    late = (pd.to_datetime(ev.date) >= pd.Timestamp(split)).to_numpy()
    for ex, every in ev.groupby("exit"):
        sub = every[seen[every.index]]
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
        out = every[~seen[every.index]]
        lines.append(f"  {ex + ' / not matched, left out':44s} {len(out):7d} {out.pct.mean():+7.2f}")
    lines += against_spy(w, ev[seen & sets["held by 3+ of the funds"]], split)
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
