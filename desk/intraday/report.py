"""Aggregates only: counts, averages and ranges per idea. Nothing here knows a ticker, a price or a date of a trade."""

from __future__ import annotations

import numpy as np
import pandas as pd

COLS = ["cfg", "day", "month", "R", "pct", "sip", "td", "gapb"]  # one row per trade; no symbol


def trades_frame(rows: list[tuple]) -> pd.DataFrame:
    return pd.DataFrame(rows, columns=COLS)


def _t(x: pd.Series) -> float:
    x = x.dropna()
    return float(x.mean() / (x.std(ddof=1) / np.sqrt(len(x)))) if len(x) > 2 and x.std(ddof=1) > 0 else float("nan")


def month_boot_ci(df: pd.DataFrame, col: str, n: int = 1000, seed: int = 7) -> tuple[float, float]:
    """95% range of the mean of `col`, resampling whole months."""
    g = df.groupby("month")[col].agg(["sum", "count"])
    if len(g) < 3:
        return float("nan"), float("nan")
    s, c = g["sum"].to_numpy(), g["count"].to_numpy()
    rng = np.random.default_rng(seed)
    ix = rng.integers(0, len(g), (n, len(g)))
    m = s[ix].sum(axis=1) / np.maximum(c[ix].sum(axis=1), 1)
    return float(np.percentile(m, 2.5)), float(np.percentile(m, 97.5))


def month_boot_gap(df: pd.DataFrame, mask: pd.Series, col: str, n: int = 1000, seed: int = 7) -> tuple[float, float]:
    """95% range of mean(col | mask) - mean(col | not mask), resampling whole months."""
    d = df.assign(_m=mask.to_numpy())
    a = d[d._m].groupby("month")[col].agg(["sum", "count"])
    b = d[~d._m].groupby("month")[col].agg(["sum", "count"])
    months = sorted(set(d.month))
    if len(months) < 3 or a.empty or b.empty:
        return float("nan"), float("nan")
    A = a.reindex(months).fillna(0).to_numpy()
    B = b.reindex(months).fillna(0).to_numpy()
    rng = np.random.default_rng(seed)
    ix = rng.integers(0, len(months), (n, len(months)))
    na, nb = A[ix, 1].sum(axis=1), B[ix, 1].sum(axis=1)
    ok = (na > 0) & (nb > 0)
    gap = (A[ix, 0].sum(axis=1)[ok] / na[ok]) - (B[ix, 0].sum(axis=1)[ok] / nb[ok])
    return float(np.percentile(gap, 2.5)), float(np.percentile(gap, 97.5))


def per_config(df: pd.DataFrame, split: int, col: str = "R") -> pd.DataFrame:
    rows = []
    for cfg, g in df.groupby("cfg"):
        c = "pct" if cfg.startswith("control") else col
        d, h = g[g.day < split][c], g[g.day >= split][c]
        rows.append(
            dict(cfg=cfg, n=len(g), mean=g[c].mean(), win=(g[c] > 0).mean() * 100, t=_t(g[c]),
                 n_dev=len(d), dev=d.mean() if len(d) else np.nan, n_held=len(h), held=h.mean() if len(h) else np.nan)
        )
    return pd.DataFrame(rows)


def _f(x: float, w: int = 6, p: int = 3) -> str:
    return f"{x:+{w}.{p}f}" if x == x else " " * (w - 1) + "-"


def table(t: pd.DataFrame) -> str:
    lines = [f"{'idea':34s} {'n':>6s} {'netR':>7s} {'win%':>5s} {'t':>6s} | {'n dev':>6s} {'dev R':>7s} | {'n held':>6s} {'held R':>7s}"]
    for r in t.itertuples():
        lines.append(f"{r.cfg:34s} {r.n:6d} {_f(r.mean,7)} {r.win:5.1f} {_f(r.t,6,1)} | {r.n_dev:6d} {_f(r.dev,7)} | {r.n_held:6d} {_f(r.held,7)}")
    return "\n".join(lines)


def pick_by_dev(t: pd.DataFrame, min_dev: int = 30) -> pd.Series | None:
    c = t[(t.n_dev >= min_dev) & t.dev.notna()]
    return None if c.empty else c.sort_values("dev", ascending=False).iloc[0]


def render(df: pd.DataFrame, split: int, header: str, split_label: str) -> str:
    out = [header, ""]
    if df.empty:
        return "\n".join(out + ["No trades were produced."])
    t = per_config(df, split)
    fam = lambda s: s.split("|")[0]
    out += [f"ALL IDEAS (net R per trade after costs; dev = trades before {split_label}, held = on or after; t = trade-level t-stat, trades on one day are not independent so it is an upper bound)", ""]
    for f in ("orb", "gapgo", "gappb", "momo", "control"):
        sub = t[t.cfg.map(fam) == f].sort_values("cfg")
        if len(sub):
            out += [table(sub), ""]
    out += ["BEST TIME FRAME OR SETTING PER FAMILY (picked on the dev half only, then judged on the held half)", ""]
    picks = {}
    for f in ("orb", "gapgo", "gappb", "momo"):
        sub = t[t.cfg.map(fam) == f]
        p = pick_by_dev(sub)
        if p is None:
            out.append(f"{f:6s} no setting had 30 trades in the dev half")
            continue
        picks[f] = p.cfg
        g = df[(df.cfg == p.cfg) & (df.day >= split)]
        lo, hi = month_boot_ci(g, "R") if len(g) else (np.nan, np.nan)
        raw = sub[sub.n_held >= 30].sort_values("held", ascending=False)
        rawtxt = f"; best by held R (in-sample, inflated by {len(sub)} tries): {raw.iloc[0].cfg} {_f(raw.iloc[0].held)}" if len(raw) else ""
        out.append(f"{f:6s} dev pick {p.cfg}: dev {_f(p.dev)} ({p.n_dev} trades) -> held {_f(p.held)} ({p.n_held} trades, 95% range {_f(lo)} to {_f(hi)}){rawtxt}")
    out.append("")
    o = t[t.cfg.str.startswith("orb|")].copy()
    if len(o):
        o["tf"] = o.cfg.str.extract(r"\|tf(\d+)\|")[0].astype(int)
        o["or"] = o.cfg.str.extract(r"\|or(\d+)\|")[0].astype(int)
        out += ["OPENING-RANGE BREAKOUT BY BAR SIZE AND RANGE LENGTH (average over the settings of each, dev | held net R)", ""]
        for key, name in (("tf", "entry bar minutes"), ("or", "range minutes")):
            for v, g in o.groupby(key):
                out.append(f"  {name:18s} {v:3d}: dev {_f(g.dev.mean())} | held {_f(g.held.mean())}  ({len(g)} settings)")
        out.append("")
        out += ["VWAP SIDE (same settings with and without 'close above VWAP', dev | held net R, averaged over 18 pairs)", ""]
        for flag in (0, 1):
            g = o[o.cfg.str.endswith(f"vwap{flag}")]
            out.append(f"  longs only above VWAP: {'yes' if flag else 'no ':3s}: dev {_f(g.dev.mean())} | held {_f(g.held.mean())}")
        out.append("")
    out += ["FILTERS ON EACH PICKED SETTING (all trades of the setting; gap = mean R of trades that pass minus fail, 95% range by month blocks)", ""]
    for f, cfg in picks.items():
        g = df[df.cfg == cfg]
        out.append(f"{f} ({cfg}): all n={len(g)} R {_f(g.R.mean())}; held R {_f(g[g.day >= split].R.mean())}")
        for name, mask in (("stock in play (first 5 minutes at unusual volume)", g.sip), ("top-down trend (above 5-, 21-, 63-day averages)", g.td), ("both", g.sip & g.td)):
            lo, hi = month_boot_gap(g, mask, "R")
            p, q = g[mask], g[~mask]
            out.append(f"   {name:52s} pass n={len(p):5d} R {_f(p.R.mean())} | fail n={len(q):5d} R {_f(q.R.mean())} | gap {_f(p.R.mean() - q.R.mean())} [{_f(lo)}, {_f(hi)}]")
    c = df[df.cfg.str.startswith("control")]
    if len(c):
        out += ["", f"CONTROL (buy the open 5 minutes in, sell the close, no stop): n={len(c)}, mean return {c.pct.mean():+.3f}% a trade after costs; stocks in play {c[c.sip].pct.mean():+.3f}% (n={int(c.sip.sum())})"]
    return "\n".join(out)
