"""Judging a recipe (features + exit + ridge strength + picks a day), the same code for champion and
challengers.

- walk-forward: for each test year, fit on every earlier, purged trade (expanding window) and score the
  year it never saw; book the top k ideas a day (one open trade per stock), net of costs;
- versus random: each trade against the average of every eligible entry that day in its size tier;
- paired: challenger minus champion on the SAME days, t-stat with months as the unit (clustered);
- bootstrap: 1,000 made-up years of 12 months drawn from the walk-forward months;
- random picks: 1,000 runs of random stocks on the same days, same number a day;
- 2x costs: the walk-forward with every trade's costs doubled;
- holdout: fit on everything before the most recent 12 months, score those 12 months once;
- deflated Sharpe ratio (Bailey & Lopez de Prado 2014): the chance the improvement is real after
  allowing for how many tries have ever been made.
"""
from __future__ import annotations

import math

import numpy as np
from scipy import stats as st

from .lab import Lab
from .model import fit, predict_rows, predict_stored, topk_per_day
from .outcomes import one_at_a_time

GATE = dict(paired_t=2.0, boot_p05=0.0, random_share=0.05, cost2x=0.0, dsr=0.95)


def tstat(x) -> float:
    x = np.asarray(x, float)
    if len(x) < 3 or x.std(ddof=1) == 0:
        return 0.0
    return float(x.mean() / x.std(ddof=1) * math.sqrt(len(x)))


# ---- booking -----------------------------------------------------------------------------------------
def book(lab: Lab, exit_name: str, rows: np.ndarray, score: np.ndarray, k: int) -> dict:
    """Top k rows a day by score among `rows` (a row mask), one open trade per stock, as trades."""
    o = lab.out[exit_name]
    ok = rows & np.isfinite(score) & lab.base_row & np.isfinite(o["y"])
    idx = np.nonzero(ok)[0]
    pick = idx[topk_per_day(lab.t[idx], score[idx], k)]
    M = np.zeros((lab.T, lab.N), bool)
    M[lab.t[pick], lab.j[pick]] = True
    tt, jj = np.nonzero(one_at_a_time(M, o["ex"]))
    net = o["net"][tt, jj].astype(float)
    cost = o["cost"][tt, jj].astype(float)
    exc = net - o["B"][tt, lab.tier[jj]]
    ex = o["ex"][tt, jj].astype(int)
    return dict(t=tt, j=jj, net=net, cost=cost, exc=np.nan_to_num(exc), ex=ex, settled=ex < lab.T)


def subset(tr: dict, m) -> dict:
    return {k: v[m] for k, v in tr.items()}


def summarize(lab: Lab, tr: dict) -> dict:
    n = len(tr["net"])
    if n < 3:
        return dict(n=n)
    m = lab.month[tr["t"]]
    cnt = np.bincount(m)
    h = cnt > 0
    mnet = np.bincount(m, tr["net"])[h]
    mexc = np.bincount(m, tr["exc"])[h] / cnt[h]
    w, lo = tr["net"][tr["net"] > 0], tr["net"][tr["net"] <= 0]
    hold = np.minimum(tr["ex"], lab.T - 1) - tr["t"]
    return dict(n=int(n), win=float(np.mean(tr["net"] > 0)), avg=float(tr["net"].mean()),
                vs_random=float(tr["exc"].mean()), t_vs_random=tstat(mexc), t_net=tstat(mnet / cnt[h]),
                avg_2x_cost=float((tr["net"] - tr["cost"]).mean()),
                payoff=float(w.mean() / -lo.mean()) if len(w) and len(lo) and lo.mean() < 0 else None,
                months_up=float(np.mean(mnet > 0)), hold_days=float(hold.mean()), total_R=float(tr["net"].sum()),
                first=str(lab.dates[tr["t"].min()]), last=str(lab.dates[tr["t"].max()]))


def paired(lab: Lab, a: dict, b: dict) -> dict:
    """a minus b on the days both traded: average net R per trade that day; months are the unit."""
    T = lab.T
    ca, cb = np.bincount(a["t"], minlength=T), np.bincount(b["t"], minlength=T)
    sa, sb = np.bincount(a["t"], a["net"], minlength=T), np.bincount(b["t"], b["net"], minlength=T)
    days = np.nonzero((ca > 0) & (cb > 0))[0]
    if len(days) < 3:
        return dict(days=int(len(days)), months=0, mean=0.0, t=0.0, sr=0.0, skew=0.0, kurt=3.0)
    d = sa[days] / ca[days] - sb[days] / cb[days]
    m = lab.month[days]
    cnt = np.bincount(m)
    h = cnt > 0
    md = np.bincount(m, d)[h] / cnt[h]
    sd = md.std(ddof=1) if len(md) > 1 else 0.0
    same = bool(np.allclose(d, 0))
    return dict(days=int(len(days)), months=int(len(md)), mean=float(d.mean()), t=0.0 if same else tstat(md),
                sr=0.0 if (same or sd == 0) else float(md.mean() / sd),
                skew=float(st.skew(md)) if not same and sd > 0 else 0.0,
                kurt=float(st.kurtosis(md, fisher=False)) if not same and sd > 0 else 3.0, identical=same)


def bootstrap_years(lab: Lab, tr: dict, months: np.ndarray, rng, runs: int = 1000) -> dict:
    """Block bootstrap: a made-up year = 12 months drawn (with replacement) from the test months, each
    month's trades kept together and in order. Months with no trade count as 0R."""
    m = lab.month[tr["t"]]
    order = np.argsort(tr["t"], kind="stable")
    per = {mm: tr["net"][order][m[order] == mm] for mm in months}
    tot, dd = np.empty(runs), np.empty(runs)
    for i in range(runs):
        pick = rng.choice(months, size=12)
        seq = np.concatenate([per[x] for x in pick] + [np.zeros(1)])
        eq = np.r_[0.0, np.cumsum(seq)]
        tot[i] = eq[-1]
        dd[i] = float(np.max(np.maximum.accumulate(eq) - eq))
    return dict(median_R=float(np.median(tot)), p05_R=float(np.percentile(tot, 5)), share_years_up=float(np.mean(tot > 0)),
                median_worst_drop_R=float(np.median(dd)), p95_worst_drop_R=float(np.percentile(dd, 95)))


def random_picks(lab: Lab, exit_name: str, tr: dict, rng, runs: int = 1000) -> dict:
    """Random stocks on the same days, the same number a day, same exit: how often is luck as good?"""
    o = lab.out[exit_name]
    if len(tr["t"]) < 3:
        return dict(random_avg_median=None, share_random_as_good=1.0)
    days = tr["t"]
    elig_t, elig_j = np.nonzero(o["ok"])
    start = np.searchsorted(elig_t, np.arange(lab.T + 1))
    cnt = (start[1:] - start[:-1])[days]
    keep = cnt > 0
    days, cnt = days[keep], cnt[keep]
    off = start[days]
    u = rng.random((runs, len(days)))
    flat = off[None, :] + np.minimum((u * cnt[None, :]).astype(np.int64), cnt[None, :] - 1)
    vals = o["net"][elig_t[flat], elig_j[flat]].astype(float)
    avgs = vals.mean(1)
    mine = float(tr["net"].mean())
    return dict(random_avg_median=float(np.median(avgs)), share_random_as_good=float(np.mean(avgs >= mine)))


def deflated_sharpe(sr: float, n_obs: int, skew: float, kurt: float, n_trials: int, var_sr: float) -> dict:
    """Bailey & Lopez de Prado (2014). sr: the observed (monthly) Sharpe ratio of the series under test;
    n_trials: every try ever made; var_sr: the variance of Sharpe ratios across tries. Returns the
    probability that the true Sharpe ratio beats the best one expected from n_trials pure-luck tries."""
    if n_obs < 3:
        return dict(dsr=0.0, sr0=float("nan"))
    g = 0.5772156649015329
    if n_trials <= 1:
        sr0 = 0.0
    else:
        z1 = st.norm.ppf(1 - 1.0 / n_trials)
        z2 = st.norm.ppf(1 - 1.0 / (n_trials * math.e))
        sr0 = math.sqrt(max(var_sr, 0.0)) * ((1 - g) * z1 + g * z2)
    den = 1 - skew * sr + (kurt - 1) / 4 * sr * sr
    if den <= 0:
        den = 1e-6
    z = (sr - sr0) * math.sqrt(n_obs - 1) / math.sqrt(den)
    return dict(dsr=float(st.norm.cdf(z)), sr0=float(sr0))


def calibration(lab: Lab, exit_name: str, p: np.ndarray) -> list:
    """Score bands on the unseen (walk-forward) years against what really happened."""
    y = lab.out[exit_name]["y"].astype(float)
    ok = np.isfinite(p) & np.isfinite(y) & lab.base_row
    if ok.sum() < 100:
        return []
    pp, yy = p[ok], y[ok]
    q = np.quantile(pp, [0, 0.5, 0.8, 0.9, 0.95, 0.99, 1])
    band = np.clip(np.searchsorted(q, pp, side="right") - 1, 0, 5)
    names = ["bottom half", "50-80%", "80-90%", "90-95%", "95-99%", "top 1%"]
    out = []
    for b in range(6):
        sel = band == b
        out.append(dict(band=names[b], score_from=float(q[b]), n=int(sel.sum()),
                        avg_R=float(yy[sel].mean()) if sel.any() else None,
                        win=float((yy[sel] > 0).mean()) if sel.any() else None))
    return out


# ---- the full evaluation -------------------------------------------------------------------------------
def walk_forward_scores(lab: Lab, recipe: dict) -> np.ndarray:
    p = np.full(len(lab.t), np.nan, np.float32)
    for s, e in lab.cal.folds:
        m = fit(lab, recipe["features"], recipe["exit"], recipe["lam"], s)
        sl = lab.day_slice(s, e)
        p[sl] = predict_rows(lab, m, sl)
    return p


def evaluate(lab: Lab, recipe: dict, seed: int = 7, runs: int = 1000) -> dict:
    rng = np.random.default_rng(seed)
    e, k = recipe["exit"], int(recipe["topk"])
    p = walk_forward_scores(lab, recipe)
    wf_rows = np.isfinite(p)
    tr = book(lab, e, wf_rows, p, k)
    wf = summarize(lab, tr)
    a, b = lab.cal.folds[0][0], lab.cal.folds[-1][1]
    months = np.unique(lab.month[a:b])
    boot = bootstrap_years(lab, tr, months, rng, runs) if len(tr["t"]) >= 3 else dict(p05_R=-1e9)
    rnd = random_picks(lab, e, tr, rng, runs)
    # Holdout: one fit on everything before the most recent 12 months, one look at those months.
    hs, he = lab.cal.holdout
    mh = fit(lab, recipe["features"], e, recipe["lam"], hs)
    ph = np.full(len(lab.t), np.nan, np.float32)
    sl = lab.day_slice(hs, he)
    ph[sl] = predict_rows(lab, mh, sl)
    htr = book(lab, e, np.isfinite(ph), ph, k)
    hold = summarize(lab, htr)
    # Drift floor (for the live check): the 5th percentile of the average of 60 CONSECUTIVE walk-forward
    # trades, every window in time order, so bad patches that come in clusters are allowed for.
    floor = None
    if len(tr["net"]) >= 60:
        x = tr["net"][np.argsort(tr["t"], kind="stable")]
        c = np.r_[0.0, np.cumsum(x)]
        floor = float(np.percentile((c[60:] - c[:-60]) / 60, 5))
    return dict(recipe=recipe, wf=wf, trades=tr, bootstrap=boot, random=rnd, holdout=hold,
                bands=calibration(lab, e, p), drift_floor_60=floor, wf_sr=_monthly_sr(lab, tr))


def _monthly_sr(lab, tr):
    if len(tr["t"]) < 3:
        return 0.0
    m = lab.month[tr["t"]]
    cnt = np.bincount(m)
    h = cnt > 0
    x = np.bincount(m, tr["net"])[h] / cnt[h]
    return float(x.mean() / x.std(ddof=1)) if len(x) > 2 and x.std() > 0 else 0.0


def gate(ch: dict, champ: dict, pr: dict, dsr: dict) -> dict:
    """Every gate a challenger must pass. Each: value, what it needs, pass or not."""
    g = {}
    g["paired_t"] = dict(value=pr["t"], need=f">= {GATE['paired_t']}", ok=pr["t"] >= GATE["paired_t"] and pr["mean"] > 0)
    p05 = ch["bootstrap"].get("p05_R", -1e9)
    g["bootstrap_p05"] = dict(value=p05, need="> 0", ok=p05 > GATE["boot_p05"])
    rs = ch["random"]["share_random_as_good"]
    g["random_share"] = dict(value=rs, need=f"<= {GATE['random_share']}", ok=rs <= GATE["random_share"])
    c2 = ch["wf"].get("avg_2x_cost", -1e9)
    g["cost_2x"] = dict(value=c2, need="> 0", ok=c2 > GATE["cost2x"])
    ha, ca = ch["holdout"].get("avg"), champ["holdout"].get("avg")
    ok = ha is not None and ha > 0 and (ca is None or ha >= ca)
    g["holdout"] = dict(value=ha, need=f">= champion's {ca if ca is None else round(ca, 3)} and > 0", ok=bool(ok))
    g["dsr"] = dict(value=dsr["dsr"], need=f">= {GATE['dsr']}", ok=dsr["dsr"] >= GATE["dsr"])
    return g


# ---- live replay: what a stored formula picked on days it had not seen ------------------------------------
def replay(lab: Lab, formula: dict, start: int, end: int | None = None) -> dict:
    """The stored formula's own picks on days [start, end), with their realized R. Only settled trades
    (their exit has happened in the bars) have a realized R; the rest are still open."""
    end = lab.T if end is None else end
    if start >= end:
        return dict(t=np.zeros(0, int), j=np.zeros(0, int), net=np.zeros(0), cost=np.zeros(0), exc=np.zeros(0),
                    ex=np.zeros(0, int), settled=np.zeros(0, bool))
    sl = lab.day_slice(start, end)
    p = np.full(len(lab.t), np.nan, np.float32)
    p[sl] = predict_stored(lab, formula, sl)
    return book(lab, formula["recipe"]["exit"], np.isfinite(p), p, int(formula["recipe"]["topk"]))
