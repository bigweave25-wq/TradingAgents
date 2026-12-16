"""report.md: the run in plain English."""
from __future__ import annotations

GATE_WORDS = {
    "paired_t": "earns more R a month than the champion over the same unseen years (t >= 2, months as the unit)",
    "bootstrap_p05": "a bad year (5th percentile of 1,000 made-up years, regimes kept together) still above 0R",
    "random_share": "beats random ideas from the same candidates and size tier, month by month (p <= 0.05)",
    "cost_2x": "still profitable with costs doubled",
    "holdout": "the last 12 months (never used to choose) at least as good as the champion's, and above 0R",
    "dsr": "deflated Sharpe ratio >= 0.95 (allowing for every try ever made)",
}
STATUS_WORDS = {
    "unproven": "the research formula, in use but never put through the gates",
    "proven": "passed every gate and then its shadow trial",
    "benched": "its live results fell below what its history allowed; do not trust its picks",
    "shadow": "passed every gate; now on trial beside the champion",
}


def _r(x, nd=2, sign=True):
    if x is None:
        return "n/a"
    if round(x, nd) == 0:
        x = 0.0
    return f"{x:+.{nd}f}" if sign else f"{x:.{nd}f}"


def _pct(x):
    return "n/a" if x is None else f"{100 * x:.0f}%"


def _wf_line(wf):
    if not wf or wf.get("n", 0) < 3:
        return "too few trades to judge"
    return (f"{wf['n']:,} trades, {_r(wf['avg'])}R a trade after costs, {_pct(wf['win'])} winners, "
            f"{_r(wf['vs_random'])}R a trade better than random entries on the same days (t {wf['t_vs_random']:.1f}), "
            f"{_r(wf['avg_2x_cost'])}R a trade with costs doubled, {wf['total_R']:+.0f}R in all, "
            f"{_pct(wf['months_up'])} of months up, held {wf['hold_days']:.0f} days on average")


def write_report(path, s):
    lab, ch, ev = s["lab"], s["champion"], s["champion_eval"]
    rec = ch["recipe"]
    folds = lab.cal.folds
    wf_from, wf_to = str(lab.dates[folds[0][0]]), str(lab.dates[folds[-1][1] - 1])
    ho_from = str(lab.dates[lab.cal.holdout[0]])
    L = []
    L.append("# Quant desk: weekly self-improvement report\n")
    L.append(f"Run {s['today']} on daily bars through {s['session']} ({lab.N:,} symbols). "
             f"{len(s['tries'])} challengers tried this run; {s['total_tries']:,} tries counted (tries.jsonl, this run's, and "
             f"the research's {s.get('research_trials', 0)} on the same years). "
             f"Took {s['seconds']:.0f} seconds.\n")
    L.append("## What changed\n")
    for e in s["events"]:
        L.append(f"- {e}")
    cad = s.get("cadence")
    passed = [t for t in s["tries"] if t["passed"]]
    if not passed:
        L.append("- No challenger passed every gate, so the formula in use did not change.")
    L.append("")
    if cad:
        L.append("## Cadence: weekly review, monthly upgrades\n")
        L.append(f"Every week the challengers are tried and logged, the shadow is watched and the champion is checked "
                 f"for drift. The formula in use changes (a shadow promoted, the yearly refit adopted) at most once every "
                 f"{cad['days']} days; a drift rollback to a safer version is always allowed.\n")
        if cad["last_change"]:
            L.append(f"- Last change: {cad['last_change']} ({cad['kind']}). Next upgrade day: {cad['next_change']}"
                     + ("" if not cad["due"] else " (an upgrade may happen now)") + ".")
        else:
            L.append("- No change yet: an upgrade may happen now.")
        wp = cad.get("would_promote")
        if wp:
            L.append(f"- **Would promote on {wp['date']}**: shadow v{wp['version']} qualified on {wp['qualified']} "
                     f"(one-sided p {wp['p_better']:.4f}) and waits for the upgrade day.")
        L.append("")
    L.append(f"## The champion: version {ch['version']}, {ch['status']}\n")
    L.append(f"Status {ch['status']}: {STATUS_WORDS.get(ch['status'], '')}. ")
    L.append(f"Recipe: {len(rec['features'])} features, exit '{rec['exit']}' ({s['exit_words'][rec['exit']]}), "
             f"ridge strength {rec['lam']:g}, the top {rec['topk']} ideas a day. Weights trained on trades through "
             f"{ch['trained_through']}.\n")
    L.append("Its honest numbers (same code as every challenger):\n")
    L.append(f"- **Walk-forward** ({wf_from} to {wf_to}; each year scored by a fit that never saw it): {_wf_line(ev['wf'])}.")
    h = ev["holdout"]
    if h.get("n", 0) >= 3:
        L.append(f"- **Holdout** (the most recent 12 months, from {ho_from}, looked at once per run and never used to "
                 f"choose): {h['n']} trades, {_r(h['avg'])}R a trade, {_pct(h['win'])} winners, {h['total_R']:+.0f}R in all, "
                 f"{_r(h['avg_2x_cost'])}R a trade with costs doubled.")
    else:
        L.append("- **Holdout**: too few trades.")
    b = ev["bootstrap"]
    if "median_R" in b:
        L.append(f"- **Monte Carlo** (1,000 made-up years of 12 walk-forward months, in blocks of {b.get('block_months', 12):.0f} "
                 f"consecutive months): a typical year {_r(b['median_R'], 0)}R, "
                 f"a bad year (5th percentile) {_r(b['p05_R'], 0)}R, {_pct(b['share_years_up'])} of years up, typical worst "
                 f"drop {b['median_worst_drop_R']:.0f}R (1 in 20: {b['p95_worst_drop_R']:.0f}R).")
    r = ev["random"]
    if r.get("random_avg") is not None:
        L.append(f"- **Random picks** from the same candidates and size tier on the same days: {_r(r['random_avg'])}R a "
                 f"trade; the picks beat them by {_r(r.get('excess'))}R a trade, t {r.get('t', 0):.1f} over "
                 f"{r.get('months', 0)} months (the chance random does as well: {r['share_random_as_good']:.3f}).")
    live = ch["stats"].get("live", {})
    if live.get("n", 0) >= 3:
        L.append(f"- **Live record** since {ch['since']} (picks on days the weights had not seen, whose trades have all "
                 f"ended): {live['n']} picks, {_r(live['avg'])}R a trade, {_pct(live['win'])} winners; "
                 f"{live.get('open_picks', 0)} more too recent to judge.")
    else:
        L.append(f"- **Live record** since {ch['since']}: {live.get('n', 0)} picks whose trades have all ended so far, too "
                 f"few to judge.")
    if ch.get("bands"):
        L.append("\nWhat a score's rank among the day's ideas has meant on the unseen years (all candidate ideas, "
                 "not only the top picks):\n")
        L.append("| rank band | ideas | avg R | winners |")
        L.append("|---|---:|---:|---:|")
        for bd in ch["bands"]:
            L.append(f"| {bd['band']} | {bd['n']:,} | {_r(bd['avg_R'])} | {_pct(bd['win'])} |")
    L.append("")
    if s.get("shadow"):
        sh = s["shadow"]
        L.append(f"## Shadow: version {sh['version']}\n")
        L.append(f"Change: {sh.get('note', '')}. Watched since {sh['since']}.\n")
    L.append("## Challengers tried this run\n")
    if s["tries"]:
        L.append("| change | its avg R | paired vs champion (R a month, t) | holdout avg R | DSR | gates failed | result |")
        L.append("|---|---:|---:|---:|---:|---|---|")
        for t in s["tries"]:
            fails = [k for k, g in t["gates"].items() if not g["ok"]]
            res = "PASSED" + (f" -> {t['promoted']}" if t["promoted"] else "") if t["passed"] else "failed"
            pr = t["paired"]
            same = " (same picks as the champion)" if pr.get("identical") else ""
            L.append(f"| {t['change']} | {_r(t['walk_forward'].get('avg'))} | {_r(pr['mean'], 2)}, t {pr['t']:.1f}{same} | "
                     f"{_r(t['holdout'].get('avg'))} | {t['dsr']['dsr']:.2f} | {', '.join(fails) or 'none'} | {res} |")
        L.append("")
        counts = {}
        for t in s["tries"]:
            for k, g in t["gates"].items():
                if not g["ok"]:
                    counts[k] = counts.get(k, 0) + 1
        if counts:
            L.append("Gates that stopped them: " + "; ".join(f"{GATE_WORDS[k]}: {v}" for k, v in counts.items()) + ".\n")
    retired = sorted(k for k, v in s["library"].items() if v.get("status") == "retired")
    if retired:
        L.append(f"Retired features (no longer tried): {', '.join(retired)}.\n")
    L.append("## The gates (all six required)\n")
    for k, v in GATE_WORDS.items():
        L.append(f"- {v}")
    L.append("\nA challenger that passes becomes a shadow first. It replaces the champion only once its picks whose "
             "trades have ended (under both exits) earn clearly more than the champion's on the same days: a one-sided "
             "p-value of 0.0075 or less at a weekly look (about 5% over a whole trial), after at least 20 such days, "
             "40 picks and 3 months.\n")
    L.append("## Words\n")
    L.append("- **R**: profit or loss in units of the risk taken (entry minus stop). +1R = made what was risked.")
    L.append("- **Walk-forward**: fit on the past only, test on the next year, move on; the score is only ever "
             "judged on data the fit never saw.")
    L.append("- **t**: how many standard errors a result is from zero; about 2 or more is unlikely to be luck "
             "for a single test. Months are the unit, so one busy day cannot fake it.")
    L.append("- **Paired**: challenger minus champion on the same days, in total R a month, so market luck cancels out "
             "and fewer trades with a higher average do not count as better.")
    L.append("- **Deflated Sharpe ratio (DSR)**: the chance the improvement is real after allowing for every try "
             "ever made; the more tries, the higher the bar.")
    L.append("- **Holdout**: the most recent 12 months, kept out of every walk-forward fit.")
    L.append("\nLimits: today's index members only (survivorship bias: stocks that died are missing), long only, "
             "daily bars, costs are assumed (10/15/25/5 bps a side by size tier, +10 bps at the open).")
    with open(path, "w") as f:
        f.write("\n".join(L) + "\n")
