"""Does the shared edge formula (edge_formula.py) help the stock desk? Research only: nothing live imports this.

Everything here was fixed before the first run:
- ideas: the quant desk's research formula (its own walk-forward and holdout picks, top 3 a day) and each of the
  24 published entry setups it is built from. All use the research exit, the same costs and one open trade a stock.
- a day's result: the average, over every trade open that day, of that day's change in R, marked at the close.
  So trades that overlap make one step. A trade's whole cost is charged on its first day.
- flat: 1% of the account at risk across an idea's open trades (the desk's limit: 2 trades x 0.5%), always.
- formula: the same 1% is the cap. Each month's stake is learned only from the days before that month.
- the yardstick: every liquid stock on every day, same exit and costs. An idea has to beat that, not only cash.

Prints averages and totals only: no ticker, no price, no date of a trade.
"""
from __future__ import annotations

import json
import os
import sys

import numpy as np

from quant import library
from quant.data import load_panel
from quant.evaluate import book, evaluate, fit, predict_rows
from quant.features import Indicators
from quant.improve import research_recipe
from quant.lab import Lab
from quant.outcomes import EXITS, njit, one_at_a_time

from . import edge_formula as ef

CAP = 0.01
RESEARCH_TRIALS = 20


@njit
def _book_days(tt, jj, ex, net, cost, O, C, atr, k, times):
    """Average change in net R a day over the trades open that day, and how many were open."""
    T = O.shape[0]
    total, count = np.zeros(T), np.zeros(T)
    for i in range(len(tt)):
        t, j = tt[i], jj[i]
        e, x = t + 1, min(ex[i], T - 1)
        entry, risk = O[e, j], k * atr[t, j]
        final = net[i] - (times - 1) * cost[i]
        was = 0.0
        for d in range(e, x + 1):
            if d == x and ex[i] < T:
                now = final
            else:
                c = C[d, j]
                now = was if np.isnan(c) else (c - entry) / risk - times * cost[i]
            total[d] += now - was
            count[d] += 1
            was = now
    return np.where(count > 0, total / np.maximum(count, 1), 0.0), count


def stakes(x, month, start, end):
    """The formula's stake for each day of [start, end), before and after the cap."""
    raw, used = np.zeros(end - start), np.zeros(end - start)
    for m in np.unique(month[start:end]):
        first = int(np.searchsorted(month, m))
        past, when = x[:first], month[:first]
        live = np.flatnonzero(past)
        if len(live) < 2:
            continue
        past, when = past[live[0]:], when[live[0]:]
        mean, error = ef.average_and_error({int(g): list(past[when == g]) for g in np.unique(when)})
        edge, swing = ef.shrink(mean, error), float(past.var(ddof=1))
        here = month[start:end] == m
        raw[here], used[here] = ef.stake(edge, swing, 9.0), ef.stake(edge, swing, CAP)
    return raw, used


def words(r):
    w = np.cumprod(1 + r)
    peak = np.maximum.accumulate(np.r_[1.0, w])[1:]
    sharpe = r.mean() / r.std() * np.sqrt(252) if r.std() > 0 else 0.0
    return f"{100 * (w[-1] - 1):+.1f}% (worst drop {100 * (w / peak - 1).min():.1f}%, Sharpe {sharpe:.2f})"


def main(bars, state):
    out = []
    lab = Lab(load_panel(bars), None, exits=("donch",), log=lambda *a: None)
    a = Indicators(lab.panel).arrays()
    O, C, atr, k = a["open"], a["close"], a["atr"], float(EXITS["donch"][0])
    start, hold, T = lab.cal.folds[0][0], lab.cal.holdout[0], lab.T
    o = lab.out["donch"]

    def days(tr, times=1.0):
        return _book_days(tr["t"].astype(np.int64), tr["j"].astype(np.int64), tr["ex"].astype(np.int64),
                          tr["net"].astype(float), tr["cost"].astype(float), O, C, atr, k, times)

    def trades(M):
        tt, jj = np.nonzero(one_at_a_time(M, o["ex"]))
        return dict(t=tt, j=jj, ex=o["ex"][tt, jj], net=o["net"][tt, jj], cost=o["cost"][tt, jj])

    # The research formula: its walk-forward picks, then its holdout picks, exactly as evaluate() makes them.
    recipe = research_recipe()
    ev = evaluate(lab, recipe, runs=50)
    m = fit(lab, recipe["features"], recipe["exit"], recipe["lam"], hold)
    p = np.full(len(lab.t), np.nan, np.float32)
    sl = lab.day_slice(hold, T)
    p[sl] = predict_rows(lab, m, sl)
    held = book(lab, "donch", np.isfinite(p), p, int(recipe["topk"]))
    tr = {n: np.r_[ev["trades"][n], held[n]] for n in ("t", "j", "ex", "net", "cost")}
    out.append(f"check: walk-forward {ev['wf']['n']} trades, holdout {ev['holdout'].get('n')} trades, "
               f"average R {ev['trades']['net'].mean():+.3f} then {held['net'].mean():+.3f}")

    any_day, _ = days(trades(lab.base & np.isfinite(o["net"])))
    books, twice, n = {"quant formula": days(tr)[0]}, {"quant formula": days(tr, 2.0)[0]}, {"quant formula": len(tr["t"])}
    for s in library.SIGNAL_NAMES:
        M = np.zeros((lab.T, lab.N), bool)
        rows = lab.raw["sig:" + s] > 0
        M[lab.t[rows], lab.j[rows]] = True
        t = trades(M & lab.base & np.isfinite(o["net"]))
        if len(t["t"]) < ef.MIN_GRADED:
            out.append(f"{s}: too few trades")
            continue
        books[s], twice[s], n[s] = days(t)[0], days(t, 2.0)[0], len(t["t"])

    tries = RESEARCH_TRIALS + len(books)
    ledger = os.path.join(state, "tries.jsonl")
    if os.path.exists(ledger):
        with open(ledger) as f:
            tries += sum("recipe" in json.loads(line) for line in f if line.strip())
    out.append(f"{lab.N} stocks and funds, {T - start} days tested, last {T - hold} are the holdout. "
               f"Tries counted: {tries}, pass mark {ef.pass_mark(tries):.0f}")

    flat, form, flat2, form2 = {}, {}, {}, {}
    for name, x in {**books, "any liquid stock (yardstick)": any_day}.items():
        raw, g = stakes(x, lab.month, start, T)
        r = x[start:]
        cut = hold - start
        cash = ef.proof_bankroll(list(r))["peak"]
        beat = ef.proof_bankroll(list(r - any_day[start:]), worst=2.0)["peak"]
        out.append(f"{name}: flat {words(CAP * r)}; formula {words(g * r)}; holdout flat {words(CAP * r[cut:])}, "
                   f"formula {words((g * r)[cut:])}; backed {100 * (g > 0).mean():.0f}% of days, at the cap "
                   f"{100 * (g >= CAP).mean():.0f}%, asked for {100 * np.median(raw):.1f}% (middle day); "
                   f"proof vs cash {cash:.1f}, vs the yardstick {beat:.1f}")
        if name in twice:
            flat[name], form[name] = CAP * r, g * r
            _, g2 = stakes(twice[name], lab.month, start, T)
            flat2[name], form2[name] = CAP * twice[name][start:], g2 * twice[name][start:]
    setups = [s for s in books if s != "quant formula"]
    for label, f, g in (("normal costs", flat, form), ("double costs", flat2, form2)):
        both = [np.mean([d[s] for s in setups], axis=0) for d in (f, g)]
        out.append(f"24 setups, equal shares, {label}: flat {words(both[0])}; formula {words(both[1])}; holdout flat "
                   f"{words(both[0][hold - start:])}, formula {words(both[1][hold - start:])}")
        out.append(f"quant formula, {label}: flat {words(f['quant formula'])}; formula {words(g['quant formula'])}")
    spy = C[:, lab.panel.syms.index("SPY")]
    r = np.nan_to_num(spy[start:] / spy[start - 1:-1] - 1)
    out.append(f"holding SPY with everything: {words(r)}; holdout {words(r[hold - start:])}")
    out.append(f"trades an idea: {min(n.values())} to {max(n.values())}")
    return out


if __name__ == "__main__":
    lines = main(sys.argv[1], sys.argv[2])
    for i in range(0, len(lines), 4):  # GitHub shows ten notices a step at most
        print("::notice::" + "%0A".join(lines[i:i + 4]))
