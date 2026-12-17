"""Quality fundamentals as they were public on each day, for a Buffett-style long-hold sleeve.

The numbers come from the SEC's XBRL company facts. Every fact carries the date its filing was made, and
the FIRST filing of a figure is used (later filings restate it), so a figure only counts from the trading
day after it was first public. Ratios: return on equity, operating margin, long-term debt to equity, and
five years of positive earnings, plus earnings yield at that day's price. Research only: no orders.
"""

from __future__ import annotations

import numpy as np
import pandas as pd

from . import common as cm
from .edgar import Client, EdgarError, pad_cik

TAGS = {
    "ni": ["NetIncomeLoss", "ProfitLoss", "NetIncomeLossAvailableToCommonStockholdersBasic"],
    "rev": ["Revenues", "RevenueFromContractWithCustomerExcludingAssessedTax", "SalesRevenueNet",
            "RevenueFromContractWithCustomerIncludingAssessedTax"],
    "op": ["OperatingIncomeLoss"],
    "equity": ["StockholdersEquity", "StockholdersEquityIncludingPortionAttributableToNoncontrollingInterest"],
    "debt": ["LongTermDebtNoncurrent", "LongTermDebt", "LongTermDebtAndCapitalLeaseObligations"],
}
FLOW = {"ni", "rev", "op"}  # duration facts (a fiscal year); the rest are balances at the year end
COLS = ["end", "filed", "ni", "rev", "op", "equity", "debt", "shares"]


def _first_prints(entries: list[dict], flow: bool) -> dict[str, tuple[float, str]]:
    """{period end: (value, filed)} for annual 10-K facts, keeping the earliest filing of each period."""
    out: dict[str, tuple[float, str]] = {}
    for e in entries:
        if not str(e.get("form", "")).startswith("10-K") or e.get("fp") != "FY" or "end" not in e or "filed" not in e:
            continue
        if flow:
            try:
                days = (pd.Timestamp(e["end"]) - pd.Timestamp(e["start"])).days
            except (KeyError, ValueError):
                continue
            if not 340 <= days <= 380:
                continue
        cur = out.get(e["end"])
        if cur is None or e["filed"] < cur[1]:
            out[e["end"]] = (float(e["val"]), e["filed"])
    return out


def annual_table(facts: dict) -> pd.DataFrame:
    """One row per fiscal year end: figures as first printed and the date they were filed (max over the figures)."""
    gaap = facts.get("facts", {}).get("us-gaap", {})
    got: dict[str, dict[str, tuple[float, str]]] = {}
    for key, tags in TAGS.items():
        merged: dict[str, tuple[float, str]] = {}
        for tag in tags:  # the first tag that has a period wins that period
            ent = gaap.get(tag, {}).get("units", {}).get("USD", [])
            for end, v in _first_prints(ent, key in FLOW).items():
                merged.setdefault(end, v)
        got[key] = merged
    shares_ent = facts.get("facts", {}).get("dei", {}).get("EntityCommonStockSharesOutstanding", {}).get("units", {}).get("shares", [])
    by_filed = {e["filed"]: float(e["val"]) for e in shares_ent if str(e.get("form", "")).startswith("10-K")}
    rows = []
    for end in sorted(got["ni"]):
        if end not in got["equity"]:
            continue
        filed = max(got[k][end][1] for k in ("ni", "equity") if end in got[k])
        r = dict(end=end, filed=filed)
        for k in TAGS:
            r[k] = got[k][end][0] if end in got[k] else np.nan
        r["shares"] = by_filed.get(filed, np.nan)
        rows.append(r)
    return pd.DataFrame(rows, columns=COLS)


def state_at(tab: pd.DataFrame, day: pd.Timestamp, price: float) -> dict | None:
    """Ratios from the newest annual figures filed before `day` (and the four years before them)."""
    if tab.empty:
        return None
    known = tab[tab.filed < day.strftime("%Y-%m-%d")].tail(5)
    if len(known) < 5:
        return None
    last = known.iloc[-1]
    span = (pd.Timestamp(last.end) - pd.Timestamp(known.iloc[0].end)).days
    if not 4 * 350 <= span <= 4 * 380:  # five consecutive years
        return None
    eq = last.equity
    if not eq or eq <= 0 or not np.isfinite(eq):
        return None
    mc = last.shares * price if np.isfinite(last.shares) and price > 0 else np.nan
    return dict(roe=last.ni / eq, opm=(last.op / last.rev) if last.rev and last.rev > 0 else np.nan,
                de=(0.0 if not np.isfinite(last.debt) else last.debt) / eq, pos5=bool((known.ni > 0).all()),
                ey=(last.ni / mc) if np.isfinite(mc) and mc > 0 else np.nan)


def load_tables(cli: Client, symbols: list[str]) -> dict[str, pd.DataFrame]:
    tick = cli.json("https://www.sec.gov/files/company_tickers.json")
    cik = {v["ticker"].upper(): v["cik_str"] for v in tick.values()}
    out: dict[str, pd.DataFrame] = {}
    miss = bad = 0
    for n, s in enumerate(symbols):
        c = cik.get(s) or cik.get(s.replace(".", "-"))
        if not c:
            miss += 1
            continue
        try:
            out[s] = annual_table(cli.json(f"https://data.sec.gov/api/xbrl/companyfacts/CIK{pad_cik(c)}.json"))
        except EdgarError:
            bad += 1
        if n % 100 == 0:
            print(f"company facts: {n}/{len(symbols)} (no SEC match {miss}, failed {bad})", flush=True)
    print(f"company facts read for {len(out)} stocks (no SEC match {miss}, failed {bad})", flush=True)
    return out


def quality_flags(w: cm.Wide, tables: dict[str, pd.DataFrame], days: list[int]) -> dict[int, dict[str, dict]]:
    """{day index: {symbol: ratios}} at the close of each day, for the stocks with five years of figures."""
    out: dict[int, dict[str, dict]] = {}
    for k in days:
        day = w.idx[k]
        row: dict[str, dict] = {}
        for s, tab in tables.items():
            if s not in w.C.columns:
                continue
            px = w.C[s].iloc[k]
            if not np.isfinite(px):
                continue
            st = state_at(tab, day, float(px))
            if st:
                row[s] = st
        out[k] = row
    return out


def passes(st: dict, kind: str) -> bool:
    ok = st["pos5"] and st["roe"] >= 0.15 and np.isfinite(st["opm"]) and st["opm"] >= 0.15 and st["de"] <= 0.5
    if kind == "quality":
        return bool(ok)
    return bool(ok and np.isfinite(st["ey"]) and st["ey"] >= 0.04)  # quality and cheap


def analyze(w: cm.Wide, tables: dict[str, pd.DataFrame], split: str, top: int = 30) -> list[str]:
    lines: list[str] = []
    me = [k for k in cm.month_end_index(w.idx) if k >= 260]
    flags = quality_flags(w, tables, me)
    liquid = cm.liquid_mask(w)
    names = list(w.C.columns)
    n_avail = np.mean([len(v) for v in flags.values()]) if flags else 0
    lines.append(f"\nSTOCKS WITH FIVE YEARS OF FIGURES ON A MONTH END (average): {n_avail:.0f}")
    picks: dict[str, dict[int, list[str]]] = {"quality (ROE 15%+, margin 15%+, debt/equity 0.5-, 5 profit years)": {},
                                              "quality and cheap (earnings yield 4%+)": {},
                                              "top %d by quality score" % top: {},
                                              "all liquid stocks, equal weight": {}}
    kinds = list(picks)
    pass_n = {k: [] for k in kinds[:3]}
    for k in me:
        liq = set(np.array(names)[liquid.iloc[k].to_numpy()])
        picks[kinds[3]][k] = sorted(liq)
        fl = {s: st for s, st in flags[k].items() if s in liq}
        for kind, label in (("quality", kinds[0]), ("cheap", kinds[1])):
            picks[label][k] = [s for s, st in fl.items() if passes(st, kind)]
            pass_n[label].append(len(picks[label][k]))
        if fl:
            df = pd.DataFrame(fl).T.astype(float)
            score = df.roe.rank(pct=True) + df.opm.rank(pct=True) - df.de.rank(pct=True) + (df.pos5 * 1.0)
            picks[kinds[2]][k] = list(score.sort_values(ascending=False).index[:top])
            pass_n[kinds[2]].append(len(picks[kinds[2]][k]))
        else:
            picks[kinds[2]][k] = []
    for kk, v in pass_n.items():
        lines.append(f"  average stocks held, {kk}: {np.mean(v):.1f}")
    rets = {k: cm.run_sleeve(w.C, v) for k, v in picks.items()}
    spy = w.C["SPY"].pct_change().fillna(0) if "SPY" in w.C else None
    lines.append("\nMONTHLY LONG-ONLY SLEEVES (equal weight, 5 bps per unit traded; cash earns nothing)")
    for lab, lo_, hi_ in (("DEV", None, pd.Timestamp(split) - pd.Timedelta(days=1)), ("HELD-OUT", pd.Timestamp(split), None)):
        lines.append(f" {lab}")
        base = rets[kinds[3]].loc[lo_:hi_]
        for k, r in rets.items():
            r = r.loc[lo_:hi_]
            r = r[r.index >= w.idx[260]]
            lines.append(cm.perf_line(k[:44], r))
            if k != kinds[3]:
                e, a, b = cm.excess_ci(r, base)
                lines.append(f"{'':46s}excess vs all liquid {e:+5.1f}%/yr [{a:+5.1f},{b:+5.1f}]")
        if spy is not None:
            s2 = spy.loc[lo_:hi_]
            lines.append(cm.perf_line("SPY", s2[s2.index >= w.idx[260]]))
    # ---- the same flags as a filter on a base set of long entries
    ev = cm.base_events(w)
    m_i = np.array(me)
    qual_pass = np.zeros(len(ev), dtype=bool)
    for r, (i, s) in enumerate(zip(ev.i.to_numpy(), ev.s.to_numpy())):
        k = m_i[np.searchsorted(m_i, i, side="right") - 1] if i >= m_i[0] else None
        qual_pass[r] = bool(k is not None and s in flags.get(int(k), {}) and passes(flags[int(k)][s], "quality"))
    lines.append("\nQUALITY FILTER ON THE BASE ENTRIES (flag from the latest month end before the entry; gap = pass minus fail)")
    late = (pd.to_datetime(ev.date) >= pd.Timestamp(split)).to_numpy()
    for ex, sub in ev.groupby("exit"):
        ix = sub.index.to_numpy()
        m = qual_pass[ix]
        if m.sum() < 30 or (~m).sum() < 30:
            lines.append(f"  {ex}: too few trades on one side (pass {m.sum()})")
            continue
        g, lo, hi = cm.month_gap(sub, m)
        d = cm.month_gap(sub[~late[ix]], m[~late[ix]])[0]
        h = cm.month_gap(sub[late[ix]], m[late[ix]])[0]
        lines.append(f"  {ex:14s} pass n {m.sum():5d} {sub.pct[m].mean():+6.2f}% fail {sub.pct[~m].mean():+6.2f}%"
                     f"  gap {g:+5.2f} [{lo:+5.2f},{hi:+5.2f}] | dev {d:+5.2f} held {h:+5.2f}")
    return lines
