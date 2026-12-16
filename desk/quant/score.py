"""`python -m quant score`: today's ideas from the champion (and, labelled apart, the shadow).

For the latest complete session (or --date), every liquid stock (price >= $5, 50-day dollar volume >= $5M)
where at least one of the 24 entry signals fired is scored: the formula was only ever trained on such
ideas, so it is not asked about anything else. Picks are the top N scores, long only, entered at the next
open with the exit's stop.
"""
from __future__ import annotations

import datetime as dt
import json
import os

import numpy as np

from .data import bars_dir_from, load_panel
from .evaluate import band_of, day_rank
from .lab import Lab
from .model import contributions, predict_stored
from .outcomes import EXIT_WORDS, EXITS
from .state import State, _clean

TIER_NAMES = ["large", "mid", "small", "etf"]


def _atr20(panel, d):
    a = max(0, d - 25)
    H, L, C = panel.high[a:d + 1], panel.low[a:d + 1], panel.close[a:d + 1]
    pc = np.vstack([np.full((1, C.shape[1]), np.nan), C[:-1]])
    with np.errstate(invalid="ignore"):
        tr = np.fmax(np.fmax(H - L, np.abs(H - pc)), np.abs(L - pc))
    tr = tr[-20:]
    ok = np.isfinite(tr).sum(0) == 20  # the same 20-day ATR as the features: a full window or nothing
    return np.where(ok, np.where(ok, tr, 0).sum(0) / 20, np.nan)


def picks_for(lab: Lab, formula: dict, d: int, top: int, atr: np.ndarray) -> list:
    sl = lab.day_slice(d, d + 1)
    if sl.stop <= sl.start:
        return []
    p = predict_stored(lab, formula, sl)
    # The band is the pick's rank among today's ideas under this formula, the measure the bands were
    # calibrated on: a raw score from one fit means nothing against another fit's scores.
    pct = day_rank(np.zeros(len(p), np.int64), p)
    order = np.argsort(-p, kind="stable")[:top]
    k = EXITS[formula["recipe"]["exit"]][0]
    out = []
    for i in order:
        r = sl.start + i
        j = int(lab.j[r])
        close = float(lab.panel.close[d, j])
        xs = {f: float(np.clip(np.nan_to_num(lab.raw[f][r], nan=formula["prep"][f]["median"]),
                               formula["prep"][f]["lo"], formula["prep"][f]["hi"])) for f in formula["features"]}
        b = band_of(formula.get("bands"), float(pct[i])) if np.isfinite(pct[i]) else None
        a = float(atr[j])
        out.append(dict(symbol=lab.panel.syms[j], side="long", predicted_r=round(float(p[i]), 4),
                        day_rank=round(float(pct[i]), 4), band=b["band"] if b else None, band_avg_r=b["avg_R"] if b else None, band_win=b["win"] if b else None,
                        entry="next open", close=round(close, 4), atr20=round(a, 4),
                        stop=round(close - k * a, 2) if np.isfinite(a) else None,
                        exit=dict(name=formula["recipe"]["exit"], rule=EXIT_WORDS[formula["recipe"]["exit"]]),
                        tier=TIER_NAMES[int(lab.tier[j])],
                        top_reasons=[dict(feature=f, contribution=round(c, 4)) for f, c in contributions(formula, xs)[:3]]))
    return out


def _num(x, nd=4):
    return round(float(x), nd) if isinstance(x, (int, float)) and np.isfinite(x) else None


def honest_stats(formula: dict) -> dict:
    """The formula's honest numbers for the desk's app feed: aggregates only, never a ticker."""
    s = formula.get("stats") or {}
    wf, ho, bs, rnd, live = (s.get(k) or {} for k in ("walk_forward", "holdout", "bootstrap", "random", "live"))
    return dict(
        walkForward=dict(trades=int(wf.get("n") or 0), avgR=_num(wf.get("avg")), winRate=_num(wf.get("win")),
                         vsRandomR=_num(wf.get("vs_random"))) if wf else None,
        holdout=dict(trades=int(ho.get("n") or 0), avgR=_num(ho.get("avg")), **{"from": ho.get("first")}, to=ho.get("last"))
        if ho else None,
        badYearR=_num(bs.get("p05_R"), 2),
        yearsUp=_num(bs.get("share_years_up")),
        randomAsGood=_num(rnd.get("share_random_as_good")),
        live=dict(trades=int(live.get("n") or 0), avgR=_num(live.get("avg"))) if live else None,
    )


def run(bars, state_dir, out=None, date=None, top=None, log=print) -> dict:
    st = State(state_dir)
    champ, shadow = st.get("champion"), st.get("shadow")
    if champ is None:
        raise SystemExit(f"No champion in {state_dir}: run `python -m quant improve` first")
    panel = load_panel(bars_dir_from(bars), st.cache)
    feats = list(dict.fromkeys(champ["features"] + (shadow["features"] if shadow else [])))
    lab = Lab(panel, st.cache, feature_names=feats, exits=(), log=log, train=False)
    d = lab.T - 1 if date is None else int(np.searchsorted(lab.dates, np.datetime64(date, "D"), side="right")) - 1
    if d < 0:
        raise SystemExit(f"no bars on or before {date}")
    atr = _atr20(panel, d)
    k = int(top or champ["recipe"]["topk"])
    res = dict(version=champ["version"], status=champ["status"], trained_through=champ["trained_through"],
               session=str(lab.dates[d]), generated=dt.datetime.now(dt.timezone.utc).isoformat(timespec="seconds"),
               universe="liquid stocks (price >= $5, 50-day dollar volume >= $5M) with at least one entry signal",
               candidates=int(lab.day_start[d + 1] - lab.day_start[d]),
               picks=picks_for(lab, champ, d, k, atr),
               shadow=None, shadow_picks=[], stats=honest_stats(champ))
    if champ["status"] == "benched":
        res["warning"] = "the champion is benched: its live results fell below its floor; do not act on these picks"
    if shadow:
        res["shadow"] = dict(version=shadow["version"], status="shadow", change=shadow.get("note"),
                             trained_through=shadow["trained_through"], since=shadow["since"])
        res["shadow_picks"] = picks_for(lab, shadow, d, int(top or shadow["recipe"]["topk"]), atr)
    res = _clean(res)
    if out:
        with open(out, "w") as f:
            json.dump(res, f, indent=1)
    os.makedirs(st.p("scores"), exist_ok=True)
    with open(os.path.join(st.p("scores"), f"{res['session']}.json"), "w") as f:
        json.dump(res, f, indent=1)
    log(f"score: {len(res['picks'])} picks for the session after {res['session']} (champion v{champ['version']}, "
        f"{champ['status']})" + (f", {len(res['shadow_picks'])} shadow picks" if shadow else ""))
    return res


def main(args) -> int:
    run(args.bars, args.state, args.out, args.date, args.top)
    return 0
