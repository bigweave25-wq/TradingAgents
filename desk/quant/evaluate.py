"""Judging a recipe (features + exit + ridge strength + picks a day), the same code for champion and
challengers.

- walk-forward: for each test year, fit on every earlier, purged trade (expanding window) and score the
  year it never saw; book the top k ideas a day (one open trade per stock), net of costs;
- versus random: each trade against the average of every eligible entry that day in its size tier;
- paired: challenger minus champion, TOTAL R a month at a fixed risk per trade (what the desk earns, so
  fewer or longer trades are not rewarded for a higher average alone), t-stat with months as the unit;
- bootstrap: 1,000 made-up years from a circular block bootstrap of the walk-forward months (blocks of
  12 consecutive months, so good and bad regimes stay together), each trade's R spread over the days it
  was open;
- random picks: each trade against random ideas from the SAME candidate pool and size tier on its day,
  judged month by month (a one-sided, month-clustered p-value), so a factor tilt that pays some months and
  costs others is not mistaken for skill;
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
from .outcomes import EXITS, one_at_a_time

GATE = dict(paired_t=2.0, boot_p05=0.0, random_share=0.05, cost2x=0.0, dsr=0.95)
BOOT_BLOCK_MONTHS = 12  # block length of the bootstrap, in consecutive months
DRIFT_PICKS = 60  # trades in one drift-check block
DRIFT_ALPHA = 0.05  # the chance, over ALL looks at a champion, of benching one that is as good as its record
DRIFT_MAX_BLOCKS = 40


def drift_alpha(k: int) -> float:
    """The false-alarm budget of the k-th drift block (k = 1, 2, ...): DRIFT_ALPHA * 6 / (pi^2 k^2). The
    budgets add up to DRIFT_ALPHA over every block ever judged, so weekly checks cannot pile up false
    alarms."""
    return DRIFT_ALPHA * 6.0 / (math.pi ** 2 * k * k)


def complete_until(lab: Lab, *exit_names: str) -> int:
    """The last signal day whose trade has ended whatever the exit did: entry at t + 1, out by t + max hold
    at the latest. Judging only picks up to this day leaves no bias from which trades have settled (with a
    trend exit, the recent trades that already ended are mostly the losers)."""
    return lab.T - 2 - max(EXITS[e][2] for e in exit_names)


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


def paired(lab: Lab, a: dict, b: dict, start: int, end: int) -> dict:
    """a minus b in TOTAL net R a month (each trade at the same fixed risk) over the signal days [start, end);
    months are the unit, and a month where neither traded counts as 0. Comparing totals, not the average R
    per trade, means a recipe cannot win by taking fewer trades (top 2 out of the same top 3 always has the
    higher average when the ranking has any skill, while earning less in all)."""
    T = lab.T
    ia = (a["t"] >= start) & (a["t"] < end)
    ib = (b["t"] >= start) & (b["t"] < end)
    sa = np.bincount(a["t"][ia], a["net"][ia], minlength=T)
    sb = np.bincount(b["t"][ib], b["net"][ib], minlength=T)
    either = (np.bincount(a["t"][ia], minlength=T) + np.bincount(b["t"][ib], minlength=T)) > 0
    d = (sa - sb)[start:end]
    m = lab.month[start:end] - lab.month[start]
    md = np.bincount(m, d)
    same = bool(np.allclose(d, 0))
    n_days = int(either[start:end].sum())
    if len(md) < 3 or n_days < 3:
        return dict(days=n_days, months=int(len(md)), mean=float(md.mean()) if len(md) else 0.0, t=0.0, sr=0.0,
                    skew=0.0, kurt=3.0, identical=same, total=float(d.sum()))
    sd = md.std(ddof=1)
    ok = not same and sd > 0
    return dict(days=n_days, months=int(len(md)), mean=float(md.mean()), t=tstat(md) if ok else 0.0,
                sr=float(md.mean() / sd) if ok else 0.0, skew=float(st.skew(md)) if ok else 0.0,
                kurt=float(st.kurtosis(md, fisher=False)) if ok else 3.0, identical=same, total=float(d.sum()))


def daily_r(lab: Lab, tr: dict, start: int, end: int) -> np.ndarray:
    """Net R a day over the days [start, end): each trade's R spread evenly over the days it was open (from
    its entry at t + 1 to its exit), so a month is credited with the trades it actually held."""
    T = lab.T
    e = tr["t"] + 1
    x = np.clip(np.minimum(tr["ex"], T - 1), e, None)
    share = tr["net"] / (x - e + 1)
    acc = np.zeros(T + 1)
    np.add.at(acc, np.minimum(e, T), share)
    np.add.at(acc, np.minimum(x + 1, T), -share)
    return np.cumsum(acc)[:T][start:end]


def bootstrap_years(lab: Lab, tr: dict, start: int, end: int, rng, runs: int = 1000,
                    block: int = BOOT_BLOCK_MONTHS) -> dict:
    """Circular block bootstrap: a made-up year is 12 walk-forward months taken in blocks of `block`
    CONSECUTIVE months, each block starting at a random month (wrapping around at the end). With the default
    of 12, each made-up year is one real 12-month stretch, so a bad stretch that lasts most of a year stays
    together, as it did in the real record; drawing months one at a time (block=1) mixes good and bad
    months and makes a bad year look far milder than the record shows. Each month keeps its own days in
    order, for the worst drop."""
    r = daily_r(lab, tr, start, end)
    m = lab.month[start:end] - lab.month[start]
    nm = int(m[-1]) + 1 if len(m) else 0
    if nm < 2:
        return dict(p05_R=-1e9)
    per = [r[m == k] for k in range(nm)]
    block = max(1, min(int(block), 12))
    tot, dd = np.empty(runs), np.empty(runs)
    for i in range(runs):
        seq = []
        while len(seq) < 12:
            k = int(rng.integers(nm))
            seq += [per[(k + q) % nm] for q in range(block)]
        eq = np.r_[0.0, np.cumsum(np.concatenate(seq[:12]))]
        tot[i] = eq[-1]
        dd[i] = float(np.max(np.maximum.accumulate(eq) - eq))
    return dict(median_R=float(np.median(tot)), p05_R=float(np.percentile(tot, 5)), share_years_up=float(np.mean(tot > 0)),
                median_worst_drop_R=float(np.median(dd)), p95_worst_drop_R=float(np.percentile(dd, 95)),
                block_months=block)


def random_picks(lab: Lab, exit_name: str, tr: dict) -> dict:
    """Is it luck? Each trade against the average of a random idea from the SAME candidate pool (the cells
    the formula chooses among: an entry signal fired, liquid) in the same size tier on the same day, so
    costs and the pool are matched. The trade-by-trade excess is averaged month by month and judged with
    months as the unit: share_random_as_good is the one-sided p-value that random picks do as well (a
    t-test on the monthly excess). Averaging each run over every trade instead would leave out the
    month-to-month swings of whatever the picks lean towards, and luck would look rare. The pool does not
    leave out stocks the random picker would still be holding (the one-open-trade rule)."""
    o = lab.out[exit_name]
    if len(tr["t"]) < 3:
        return dict(random_avg=None, share_random_as_good=1.0, t=0.0, months=0)
    y = o["y"]
    ok = lab.base_row & np.isfinite(y)
    key = lab.t[ok].astype(np.int64) * 4 + lab.tier[lab.j[ok]]
    s = np.bincount(key, y[ok].astype(float), minlength=lab.T * 4)
    c = np.bincount(key, minlength=lab.T * 4)
    with np.errstate(invalid="ignore", divide="ignore"):
        pool = np.where(c > 0, s / np.maximum(c, 1), np.nan)
    rv = pool[tr["t"].astype(np.int64) * 4 + lab.tier[tr["j"]]]
    keep = np.isfinite(rv)
    if keep.sum() < 3:
        return dict(random_avg=None, share_random_as_good=1.0, t=0.0, months=0)
    exc = tr["net"][keep] - rv[keep]
    m = lab.month[tr["t"][keep]]
    cnt = np.bincount(m)
    h = cnt > 0
    mexc = np.bincount(m, exc)[h] / cnt[h]
    t = tstat(mexc)
    p = float(st.t.sf(t, len(mexc) - 1)) if len(mexc) >= 3 and t != 0.0 else (0.5 if len(mexc) >= 3 else 1.0)
    return dict(random_avg=float(rv[keep].mean()), share_random_as_good=p, t=float(t), months=int(len(mexc)),
                excess=float(exc.mean()))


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


BAND_EDGES = [0, 0.5, 0.8, 0.9, 0.95, 0.99]
BAND_NAMES = ["bottom half", "50-80%", "80-90%", "90-95%", "95-99%", "top 1%"]


def day_rank(t: np.ndarray, p: np.ndarray) -> np.ndarray:
    """Each score's place among that day's finite scores, 0 (lowest) to 1 (highest); a lone idea is 1.
    A rank, not the raw score, so a band means the same thing for every fit of the formula."""
    out = np.full(len(p), np.nan)
    idx = np.nonzero(np.isfinite(p))[0]
    if len(idx) == 0:
        return out
    order = idx[np.lexsort((p[idx], t[idx]))]
    ts = t[order]
    first = np.r_[True, ts[1:] != ts[:-1]]
    gs = np.nonzero(first)[0]
    grp = np.cumsum(first) - 1
    n = np.diff(np.r_[gs, len(ts)])[grp]
    rank = np.arange(len(ts)) - gs[grp]
    out[order] = np.where(n > 1, rank / np.maximum(n - 1, 1), 1.0)
    return out


def band_of(bands: list, pct: float):
    """The band a within-day rank falls in (bands from calibration())."""
    cur = None
    for b in bands or []:
        if "pct_from" in b and pct >= b["pct_from"]:
            cur = b
    return cur


def calibration(lab: Lab, exit_name: str, p: np.ndarray) -> list:
    """Bands of the within-day score rank on the unseen (walk-forward) years against what really happened.
    Live picks are banded by their rank among that day's ideas under the live formula, the same measure."""
    y = lab.out[exit_name]["y"].astype(float)
    pct = day_rank(lab.t, p)
    ok = np.isfinite(pct) & np.isfinite(y) & lab.base_row
    if ok.sum() < 100:
        return []
    pp, yy = pct[ok], y[ok]
    band = np.clip(np.searchsorted(BAND_EDGES, pp, side="right") - 1, 0, 5)
    out = []
    for b in range(6):
        sel = band == b
        out.append(dict(band=BAND_NAMES[b], pct_from=float(BAND_EDGES[b]), n=int(sel.sum()),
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
    boot = bootstrap_years(lab, tr, a, b, rng, runs) if len(tr["t"]) >= 3 else dict(p05_R=-1e9)
    rnd = random_picks(lab, e, tr)
    # Holdout: one fit on everything before the most recent 12 months, one look at those months.
    hs, he = lab.cal.holdout
    mh = fit(lab, recipe["features"], e, recipe["lam"], hs)
    ph = np.full(len(lab.t), np.nan, np.float32)
    sl = lab.day_slice(hs, he)
    ph[sl] = predict_rows(lab, mh, sl)
    htr = book(lab, e, np.isfinite(ph), ph, k)
    hold = summarize(lab, htr)
    return dict(recipe=recipe, wf=wf, trades=tr, bootstrap=boot, random=rnd, holdout=hold,
                bands=calibration(lab, e, p), drift_floors=drift_floors(tr), wf_sr=_monthly_sr(lab, tr))


def drift_floors(tr: dict, n: int = DRIFT_PICKS, blocks: int = DRIFT_MAX_BLOCKS) -> list | None:
    """Floors for the live drift check, one per block of n live trades: for block k, the drift_alpha(k)
    quantile of the average of n CONSECUTIVE walk-forward trades (every window in time order, so bad
    patches that come in clusters are allowed for). Walk-forward outcomes are complete, and the live check
    judges only complete trades, so both see the same thing."""
    if len(tr["net"]) < n:
        return None
    x = tr["net"][np.argsort(tr["t"], kind="stable")]
    c = np.r_[0.0, np.cumsum(x)]
    w = (c[n:] - c[:-n]) / n
    return [float(np.quantile(w, drift_alpha(k))) for k in range(1, blocks + 1)]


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
    g["random_share"] = dict(value=rs, need=f"p <= {GATE['random_share']}", ok=rs <= GATE["random_share"])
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
    (their exit has happened in the bars) have a realized R; the rest are marked at the last close. To
    judge a formula, keep the picks up to complete_until(), never only the settled ones: which trades have
    settled depends on how they went."""
    end = lab.T if end is None else end
    if start >= end:
        return dict(t=np.zeros(0, int), j=np.zeros(0, int), net=np.zeros(0), cost=np.zeros(0), exc=np.zeros(0),
                    ex=np.zeros(0, int), settled=np.zeros(0, bool))
    sl = lab.day_slice(start, end)
    p = np.full(len(lab.t), np.nan, np.float32)
    p[sl] = predict_stored(lab, formula, sl)
    return book(lab, formula["recipe"]["exit"], np.isfinite(p), p, int(formula["recipe"]["topk"]))
