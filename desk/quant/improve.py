"""`python -m quant improve`: the weekly self-improvement loop.

1. Load the bars and the lab (cached).
2. No champion yet: fit the research formula and record it as version 1, status "unproven".
3. Shadow check: a challenger that passed every gate earlier is watched beside the champion on days
   neither had seen. Only picks whose trades have ended whatever either exit did are compared (so which
   trades happen to have settled cannot tilt it), in total R a month. It becomes the champion (the old one
   is kept as previous.json) once, after >= 20 such days, >= 40 such picks and >= 3 months, it beats the
   champion with a one-sided, month-clustered p-value <= SHADOW_P; it is dropped once it is that clearly
   worse. SHADOW_P is small because the same shadow is looked at every week: simulated, it keeps the
   chance of promoting a shadow no better than the champion near 5% over the whole trial.
4. Drift check: the champion's own live picks, only those whose trades have ended whatever the exit did,
   in blocks of 60 in time order. Each block is judged once, against the drift_alpha(k) quantile of the
   averages of 60 consecutive walk-forward trades; the budgets add up to 5% over every block ever judged,
   so weekly checks do not pile up false alarms. A block below its floor benches the champion, restores
   previous.json if there is one, and keeps the benched recipe out of the challengers for a year of new
   bars (the same walk-forward evidence would otherwise pass it straight back).
5. Challengers (at most --max-tries, chosen by a seeded rotation, least-tried first) are judged with the
   same code as the champion. Each try goes into tries.jsonl the moment it has been judged, pass or fail,
   so a run that crashes or times out later still counts it. The deflated Sharpe ratio counts every try
   in tries.jsonl, every try this run plans, and RESEARCH_TRIALS for the research's own comparisons on
   the same years.
6. The best challenger that passes EVERY gate becomes the shadow (never straight to champion). Versions
   are never reused: a new shadow's number is above every version ever recorded.
7. Weekly review, monthly upgrades (cadence.py): everything above is judged and logged every week, but the
   formula in use changes (a shadow promoted, the yearly refit adopted) at most once per 28 days. A shadow
   that qualifies early waits, and report.md says "would promote on <date>". A drift rollback is always
   allowed (it reduces risk) and is noted as such.
8. report.md says what happened in plain English.
"""
from __future__ import annotations

import datetime as dt
import json
import time

import numpy as np
from scipy import stats as sst

from . import cadence, library
from .data import bars_dir_from, load_panel
from .evaluate import (DRIFT_PICKS, GATE, complete_until, deflated_sharpe, drift_alpha, evaluate, gate, paired,
                       replay, subset, summarize)
from .lab import Lab
from .model import fit
from .outcomes import CHALLENGER_EXITS, EXIT_WORDS
from .report import write_report
from .state import State

RESEARCH_RECIPE = dict(exit="donch", lam=0.01, topk=3)
# The shadow trial, counted in days whose picks' trades have ended under both exits.
SHADOW_MIN_DAYS, SHADOW_MIN_PICKS, SHADOW_MIN_MONTHS, SHADOW_MAX_DAYS = 20, 40, 3, 250
SHADOW_P = 0.0075  # one-sided, at each weekly look; about 5% over a whole trial of weekly looks (simulated)
RETIRE_AFTER = 3
REFIT_EVERY_DAYS = 252
BLOCK_BENCHED_DAYS = 252  # a benched recipe is not tried again until this many new sessions of bars
# The research (desk/quant was built from it) compared these formulas on the same walk-forward years and
# the same most recent 12 months before any try was logged: 9 exits x top 3 and top 10 a day (18), the
# score-band sizing ladder and the A/B/C exit router. Its entry-signal grid is not counted: the formula
# uses all 24 signals, not the grid's winners. Every DSR counts these on top of tries.jsonl.
RESEARCH_TRIALS = 20


def tries_of(rows: list) -> list:
    """The try lines of tries.jsonl (other lines record events, such as which try became a shadow)."""
    return [r for r in rows if r.get("kind", "try") == "try"]


def recipe_key(rec: dict) -> str:
    return json.dumps(dict(features=sorted(rec["features"]), exit=rec["exit"], lam=round(float(rec["lam"]), 12),
                           topk=int(rec["topk"])), sort_keys=True)


def next_version(st: State, rows: list) -> int:
    """One above every formula version ever recorded: the current files, every benched one and every
    version named in tries.jsonl, so quant@vN always means one formula."""
    vs = [0]
    for name in ("champion", "previous", "shadow", "benched"):
        f = st.get(name)
        if f:
            vs.append(int(f.get("version", 0)))
    for b in st.get("blacklist") or []:
        vs.append(int(b.get("version", 0)))
    for r in rows:
        for k in ("champion_version", "version"):
            if isinstance(r.get(k), int):
                vs.append(r[k])
    return max(vs) + 1


def blocked_recipes(st: State, lab: Lab) -> set:
    """Recipes benched less than BLOCK_BENCHED_DAYS sessions ago: judged on this data already."""
    out = set()
    for b in st.get("blacklist") or []:
        if lab.T - 1 - day_index(lab, b["session"]) < BLOCK_BENCHED_DAYS:
            out.add(b["key"])
    return out


def drift_check(lab: Lab, champ: dict) -> dict:
    """The champion's live picks whose trades have ended whatever the exit did, in blocks of DRIFT_PICKS in
    time order. Blocks not judged before are judged now, each once, against its own floor."""
    hold_end = complete_until(lab, champ["recipe"]["exit"])
    c_idx = day_index(lab, champ["since"])
    live = replay(lab, champ, c_idx, max(c_idx, hold_end + 1))
    x = live["net"][np.argsort(live["t"], kind="stable")]
    floors = champ.get("drift_floors")
    done = int(champ.get("drift_blocks_judged", 0))
    blocks = len(x) // DRIFT_PICKS
    out = dict(picks=int(len(x)), blocks=blocks, judged=[], benched=False)
    if not floors:
        return out
    for k in range(done + 1, blocks + 1):
        avg = float(x[(k - 1) * DRIFT_PICKS:k * DRIFT_PICKS].mean())
        floor = float(floors[min(k, len(floors)) - 1])
        out["judged"].append(dict(block=k, avg=avg, floor=floor, alpha=drift_alpha(k)))
        out["last_block_avg"], out["floor"] = avg, floor
        if avg < floor:
            out["benched"] = True
            out["block"] = k
            break
    out["blocks_judged"] = out["judged"][-1]["block"] if out["judged"] else done
    return out


def research_recipe() -> dict:
    return dict(features=library.research_features(), **RESEARCH_RECIPE)


def day_index(lab: Lab, date: str) -> int:
    return int(np.searchsorted(lab.dates, np.datetime64(date, "D")))


def make_formula(lab: Lab, recipe: dict, ev: dict, version: int, status: str, note: str, today: str) -> dict:
    """Fit the recipe on every settled trade so far: the weights used live."""
    m = fit(lab, recipe["features"], recipe["exit"], recipe["lam"], lab.T)
    last = str(lab.dates[-1])
    return dict(version=version, status=status, recipe=recipe, features=list(recipe["features"]),
                mu=m["mu"], sd=m["sd"], w=m["w"], b=m["b"], n_train=m["n"],
                prep={f: lab.prep[f] for f in recipe["features"]}, trained_through=last, since=last,
                created=today, note=note, stats=stats_of(ev), bands=ev["bands"],
                drift_floors=ev["drift_floors"], drift_blocks_judged=0, history=[])


def stats_of(ev: dict) -> dict:
    return dict(walk_forward=ev["wf"], holdout=ev["holdout"], bootstrap=ev["bootstrap"], random=ev["random"])


def challengers(champ: dict, lib: dict, blocked: set | frozenset = frozenset()) -> list[tuple]:
    out = _all_challengers(champ, lib)
    return [c for c in out if recipe_key(c[2]) not in blocked]


def _all_challengers(champ: dict, lib: dict) -> list[tuple]:
    r = champ["recipe"]
    feats = r["features"]
    out = [("refit", "refit the champion on the newest data (same recipe)", dict(r))]
    for f in library.REGISTRY:
        if f not in feats and lib.get(f, {}).get("status") != "retired":
            out.append((f"add:{f}", f"add the feature {f}", dict(r, features=feats + [f])))
    if len(feats) > 1:
        for f in feats:
            out.append((f"drop:{f}", f"drop the feature {f}", dict(r, features=[x for x in feats if x != f])))
    for e in CHALLENGER_EXITS:
        if e != r["exit"]:
            out.append((f"exit:{e}", f"switch the exit to {e}", dict(r, exit=e)))
    for mult in (0.3, 3):
        out.append((f"lam:x{mult}", f"ridge strength x{mult} ({r['lam'] * mult:g})", dict(r, lam=r["lam"] * mult)))
    for k in (2, 3, 5):
        if k != r["topk"]:
            out.append((f"topk:{k}", f"take the top {k} ideas a day instead of {r['topk']}", dict(r, topk=k)))
    return out


def choose(all_ch: list, ledger_rows: list, version: int, n: int, seed: int) -> list:
    """Least-tried first (against the current champion version), spread across the kinds of change (refit,
    add, drop, exit, ridge strength, picks a day) so each run tries a mix; ties in a seeded shuffle that
    changes each run. Every challenger gets its turn, and no run repeats the last one's picks."""
    tried = {}
    ledger_rows = tries_of(ledger_rows)
    for r in ledger_rows:
        if r.get("champion_version") == version:
            tried[r["id"]] = tried.get(r["id"], 0) + 1
    runs = len({r.get("run") for r in ledger_rows})
    rng = np.random.default_rng(seed + runs)
    tiebreak = rng.permutation(len(all_ch))
    kind = [c[0].split(":")[0] for c in all_ch]
    within = {}
    pos = np.zeros(len(all_ch), int)
    for i in sorted(range(len(all_ch)), key=lambda i: (tried.get(all_ch[i][0], 0), tiebreak[i])):
        pos[i] = within.get(kind[i], 0)
        within[kind[i]] = pos[i] + 1
    order = sorted(range(len(all_ch)), key=lambda i: (tried.get(all_ch[i][0], 0), pos[i], tiebreak[i]))
    return [all_ch[i] for i in order[:n]]


def run(bars: str | None, state_dir: str, max_tries: int = 12, only: list | None = None, seed: int = 20261216,
        runs: int = 1000, log=print, today: str | None = None, bootstrap_recipe: dict | None = None) -> dict:
    t0 = time.time()
    today = today or dt.date.today().isoformat()
    st = State(state_dir)
    ledger_rows = st.ledger.read()  # fails loudly if a past line was edited
    panel = load_panel(bars_dir_from(bars), st.cache)
    champ, shadow = st.get("champion"), st.get("shadow")
    exits = list(CHALLENGER_EXITS) + [x["recipe"]["exit"] for x in (champ, shadow) if x]
    lab = Lab(panel, st.cache, exits=exits, log=log)
    session = str(lab.dates[-1])
    events, lib = [], st.library()
    run_id = f"{today}#{len({r.get('run') for r in ledger_rows}) + 1}"

    # ---- 1. bootstrap ---------------------------------------------------------------------------------
    bootstrapped = False
    if champ is None:
        rec = dict(research_recipe(), **(bootstrap_recipe or {}))
        ev = evaluate(lab, rec, runs=runs)
        champ = make_formula(lab, rec, ev, 1, "unproven",
                             "the research formula (44 features, Donchian exit, top 3 a day); it has not "
                             "passed the promotion gates", today)
        st.put("champion", champ)
        events.append(f"No champion existed: the research formula was fitted and recorded as version 1, "
                      f"status unproven (it never had to pass the gates).")
        bootstrapped = True

    # ---- 2. shadow check --------------------------------------------------------------------------------
    shadow_note, promoted_now, would_promote = None, False, None
    if shadow:
        s_idx = day_index(lab, shadow["since"])
        days = lab.T - 1 - s_idx
        end = max(s_idx, complete_until(lab, shadow["recipe"]["exit"], champ["recipe"]["exit"]) + 1)
        a, b = replay(lab, shadow, s_idx, end), replay(lab, champ, s_idx, end)
        pr = paired(lab, a, b, s_idx, end)
        n_set, full = int(len(a["t"])), end - s_idx
        df = pr["months"] - 1
        usable = df >= 2 and not pr["identical"]
        p_better = float(sst.t.sf(pr["t"], df)) if usable else 1.0
        p_worse = float(sst.t.cdf(pr["t"], df)) if usable else 1.0
        shadow_note = dict(days=days, complete_days=full, settled_picks=n_set, months=pr["months"],
                           paired_mean=pr["mean"], paired_t=pr["t"], paired_days=pr["days"], p_better=p_better,
                           p_worse=p_worse, shadow_avg=float(a["net"].mean()) if n_set else None,
                           champion_avg=float(b["net"].mean()) if len(b["net"]) else None)
        ready = full >= SHADOW_MIN_DAYS and n_set >= SHADOW_MIN_PICKS and pr["months"] >= SHADOW_MIN_MONTHS
        qualifies = ready and p_better <= SHADOW_P
        if qualifies and cadence.change_due(st, today):
            old = champ
            champ = dict(shadow, status="proven", promoted=today, drift_blocks_judged=0)
            champ["history"] = (old.get("history") or []) + [dict(
                date=today, event=f"v{old['version']} replaced by v{shadow['version']}",
                why=f"shadow beat the champion on {full} days of complete picks (p {p_better:.4f})")]
            st.put("previous", old)
            st.put("champion", champ)
            st.remove("shadow")
            promoted_now = True
            cadence.mark(st, today, "promotion", champ["version"], f"shadow v{champ['version']} replaced v{old['version']}")
            for f in old["recipe"]["features"]:
                if f not in champ["recipe"]["features"]:
                    lib.setdefault(f, {})["status"] = "retired"
                    lib[f]["note"] = f"dropped by v{champ['version']}"
            events.append(f"Shadow v{shadow['version']} became the champion: on {full} trading days whose picks' trades "
                          f"have all ended, its {n_set} picks earned {pr['mean']:+.2f}R a month more than the champion's "
                          f"on the same days (t {pr['t']:.1f} over {pr['months']} months, one-sided p {p_better:.4f}, "
                          f"needed <= {SHADOW_P}). The old champion v{old['version']} is kept as previous.json for rollback.")
            shadow = None
        elif qualifies:
            # It has earned its place, but the formula in use changes at most once every CADENCE_DAYS.
            when = cadence.next_change(st, today)
            would_promote = dict(version=shadow["version"], date=when, qualified=today, p_better=p_better)
            events.append(f"Shadow v{shadow['version']} qualifies to become the champion (on {full} trading days of "
                          f"complete picks it earns {pr['mean']:+.2f}R a month more, one-sided p {p_better:.4f}, needed "
                          f"<= {SHADOW_P}), but the formula changed {cadence.days_since(st, today)} days ago "
                          f"({cadence.last_change(st)}) and upgrades come at most once every {cadence.CADENCE_DAYS} days: "
                          f"would promote on {when}, if it still qualifies at that week's look.")
        elif ready and p_worse <= SHADOW_P:
            st.remove("shadow")
            events.append(f"Shadow v{shadow['version']} was dropped: on {full} trading days whose picks' trades have all "
                          f"ended, it earned {pr['mean']:+.2f}R a month less than the champion (one-sided p {p_worse:.4f}).")
            shadow = None
        elif full > SHADOW_MAX_DAYS:
            st.remove("shadow")
            events.append(f"Shadow v{shadow['version']} expired: {full} trading days of complete picks without beating "
                          f"the champion clearly ({pr['mean']:+.2f}R a month, one-sided p {p_better:.3f}).")
            shadow = None
        else:
            events.append(f"Shadow v{shadow['version']} is still being watched: {full} trading days of complete picks "
                          f"(needs {SHADOW_MIN_DAYS}, {SHADOW_MIN_MONTHS} months), {n_set} picks (needs "
                          f"{SHADOW_MIN_PICKS}); so far {pr['mean']:+.2f}R a month against the champion"
                          + (f", one-sided p {p_better:.3f} (needs <= {SHADOW_P})." if usable else "."))

    # ---- 3. drift check -----------------------------------------------------------------------------------
    drift = None
    if promoted_now:
        events.append("Drift check skipped: the new champion's shadow trial was this run's check.")
    elif not bootstrapped:
        drift = drift_check(lab, champ)
        champ["drift_blocks_judged"] = drift.get("blocks_judged", champ.get("drift_blocks_judged", 0))
        if drift["benched"]:
            avg, floor, k = drift["last_block_avg"], drift["floor"], drift["block"]
            prev = st.get("previous")
            benched = dict(champ, status="benched", benched=today)
            st.put("benched", benched)
            bl = st.get("blacklist") or []
            bl.append(dict(key=recipe_key(champ["recipe"]), version=champ["version"], benched=today, session=session))
            st.put("blacklist", bl)
            why = (f"its live block {k} (picks {(k - 1) * DRIFT_PICKS + 1} to {k * DRIFT_PICKS} whose trades have ended) "
                   f"averaged {avg:+.2f}R, below the {floor:+.2f}R its walk-forward allows for that block "
                   f"(a {100 * drift_alpha(k):.2f}% chance for a formula as good as its record)")
            if prev:
                champ = dict(prev, status=prev.get("status", "proven"), restored=today, since=session, drift_blocks_judged=0)
                champ["history"] = (prev.get("history") or []) + [dict(date=today, event=f"restored after v{benched['version']} was benched")]
                st.put("champion", champ)
                st.remove("previous")
                events.append(f"ROLLBACK: champion v{benched['version']} is benched: {why}. v{champ['version']} "
                              f"(previous.json) is the champion again, and the benched recipe is not tried again "
                              f"for {BLOCK_BENCHED_DAYS} sessions.")
                if not cadence.change_due(st, today):
                    events.append(f"Rollback allowed inside the monthly upgrade limit (the formula last changed "
                                  f"{cadence.days_since(st, today)} days ago, on {cadence.last_change(st)}): going back "
                                  f"to a safer version is not an upgrade. The {cadence.CADENCE_DAYS} days start again today.")
                cadence.mark(st, today, "rollback", champ["version"], f"v{benched['version']} benched by the drift check")
            else:
                champ = benched
                st.put("champion", champ)
                events.append(f"BENCHED: champion v{benched['version']}: {why}. There is no previous champion to "
                              f"restore, so it stays benched: treat its picks as untrusted until a challenger "
                              f"passes the gates.")
        elif drift["judged"]:
            j = drift["judged"][-1]
            events.append(f"Drift check passed: live block {j['block']} of {DRIFT_PICKS} complete picks averaged "
                          f"{j['avg']:+.2f}R (floor {j['floor']:+.2f}R).")
        elif not champ.get("drift_floors"):
            events.append("Drift check: no floor yet (too few walk-forward trades); it is computed this run.")
        else:
            events.append(f"Drift check: {drift['picks'] % DRIFT_PICKS} of {DRIFT_PICKS} live picks whose trades have "
                          f"ended toward block {drift['blocks'] + 1} ({drift['blocks']} judged already), not enough "
                          f"to judge it yet.")

    # ---- 4. the champion's honest numbers, same code as every challenger ------------------------------------
    champ_ev = evaluate(lab, champ["recipe"], runs=runs)
    champ["stats"] = stats_of(champ_ev)
    champ["stats"]["evaluated"] = today
    champ["bands"], champ["drift_floors"] = champ_ev["bands"], champ_ev["drift_floors"]
    # The live record counts only picks whose trades have ended whatever the exit did (the drift check's
    # picks): the settled ones alone would be mostly a trend exit's quick losers.
    live = replay(lab, champ, day_index(lab, champ["since"]))
    done = live["t"] <= complete_until(lab, champ["recipe"]["exit"])
    champ["stats"]["live"] = summarize(lab, subset(live, done)) | dict(open_picks=int((~done).sum()))

    # Scheduled refit: the walk-forward tested "refit once a year on everything so far"; do the same live.
    tt_idx = day_index(lab, champ["trained_through"])
    refit_wanted = (lab.T - 1 - tt_idx) >= REFIT_EVERY_DAYS and champ["status"] != "benched" and shadow is None
    if refit_wanted and not cadence.change_due(st, today):
        events.append(f"Yearly refit is due but waits for the monthly upgrade day: the formula changed "
                      f"{cadence.days_since(st, today)} days ago ({cadence.last_change(st)}). It will be adopted on "
                      f"{cadence.next_change(st, today)} or the first weekly run after.")
    if refit_wanted and cadence.change_due(st, today):
        new = make_formula(lab, champ["recipe"], champ_ev, champ["version"], champ["status"], champ.get("note", ""), today)
        new["history"] = (champ.get("history") or []) + [dict(date=today, event="yearly refit, same recipe")]
        new["refits"] = champ.get("refits", 0) + 1
        champ = new
        cadence.mark(st, today, "refit", champ["version"], "yearly refit, same recipe")
        events.append(f"Yearly refit: the champion's weights were refitted on every settled trade through {session} "
                      f"(same recipe; this is the schedule the walk-forward tested). Its live record restarts today.")
    st.put("champion", champ)

    # ---- 5. challengers ----------------------------------------------------------------------------------------
    blocked = blocked_recipes(st, lab)
    all_ch = challengers(champ, lib, blocked)
    if only:
        picked = [c for c in all_ch if c[0] in only]
        missing = set(only) - {c[0] for c in picked}
        if missing:
            raise SystemExit(f"unknown or blocked challenger(s): {', '.join(sorted(missing))}")
    else:
        picked = choose(all_ch, ledger_rows, champ["version"], max_tries, seed)
    prior = tries_of(ledger_rows)
    # Every try this run plans is counted from the first one on: a run cut short can only over-count.
    n_total = RESEARCH_TRIALS + len(prior) + len(picked)
    srs = [r["paired"]["sr"] for r in prior if r.get("paired", {}).get("sr") is not None and not r.get("paired", {}).get("identical")]
    wa, wb = lab.cal.folds[0][0], lab.cal.folds[-1][1]
    results, passers = [], []
    for cid, words, rec in picked:
        tt = time.time()
        ev = evaluate(lab, rec, runs=runs)
        pr = paired(lab, ev["trades"], champ_ev["trades"], wa, wb)
        if not pr.get("identical"):
            srs.append(pr["sr"])
        var_sr = max(float(np.var(srs, ddof=1)) if len(srs) >= 2 else 0.0, 1.0 / max(pr["months"], 1))
        d = deflated_sharpe(pr["sr"], pr["months"], pr["skew"], pr["kurt"], n_total, var_sr)
        g = gate(ev, champ_ev, pr, d)
        ok = all(x["ok"] for x in g.values())
        kind, _, fname = cid.partition(":")
        entry = dict(date=today, run=run_id, session=session, id=cid, change=words, champion_version=champ["version"],
                     recipe=dict(rec, n_features=len(rec["features"])),
                     walk_forward=ev["wf"], holdout=ev["holdout"], bootstrap=ev["bootstrap"], random=ev["random"],
                     paired=pr, dsr=dict(d, n_trials=n_total, research_trials=RESEARCH_TRIALS, var_sr=var_sr),
                     gates=g, passed=ok, promoted=None)
        if kind in ("add", "drop") and fname in library.REGISTRY:
            entry["feature_fp"] = library.REGISTRY[fname].fingerprint
        st.ledger.append(entry)  # now, not at the end: a crash or timeout later in the run still counts it
        log(f"  {cid}: avg {ev['wf'].get('avg', float('nan')):+.3f}R vs champion {champ_ev['wf'].get('avg', float('nan')):+.3f}R, "
            f"paired {pr['mean']:+.2f}R a month t {pr['t']:.2f} ({time.time() - tt:.1f}s)")
        res = dict(entry=entry, rec=rec, ev=ev)
        results.append(res)
        if ok:
            passers.append(res)
        if kind == "add":
            li = lib.setdefault(fname, {})
            li["tries"] = li.get("tries", 0) + 1
            li["fingerprint"] = entry.get("feature_fp")
            if not ok:
                li["fails"] = li.get("fails", 0) + 1
                if li["fails"] >= RETIRE_AFTER:
                    li["status"] = "retired"
                    li["note"] = f"failed its add test {li['fails']} times"
            st.put("library", lib)
    best = max(passers, key=lambda r: r["entry"]["paired"]["t"]) if passers else None
    new_shadow = None
    if best is not None:
        if shadow is None:
            v = next_version(st, st.ledger.read())
            new_shadow = make_formula(lab, best["rec"], best["ev"], v, "shadow", best["entry"]["change"], today)
            new_shadow["from_try"] = best["entry"]["id"]
            st.put("shadow", new_shadow)
            st.ledger.append(dict(kind="shadow", date=today, run=run_id, session=session, id=best["entry"]["id"],
                                  version=v, champion_version=champ["version"]))
            best["entry"]["promoted"] = "shadow"
            events.append(f"Challenger '{best['entry']['change']}' passed every gate and is now shadow v{v}: it will be "
                          f"scored beside the champion and takes over only once its complete picks beat the "
                          f"champion's clearly (one-sided p <= {SHADOW_P}, after at least {SHADOW_MIN_DAYS} days, "
                          f"{SHADOW_MIN_PICKS} picks and {SHADOW_MIN_MONTHS} months).")
        else:
            best["entry"]["promoted"] = "waiting: a shadow is already being watched"
            events.append(f"Challenger '{best['entry']['change']}' passed every gate, but shadow v{shadow['version']} "
                          f"is still being watched; it will have to pass again later.")
    st.put("library", lib)
    summary = dict(today=today, session=session, champion=champ, shadow=new_shadow or shadow, events=events,
                   tries=[r["entry"] for r in results], total_tries=n_total, champion_eval=champ_ev,
                   drift=drift, shadow_check=shadow_note, cadence=cadence.summary(st, today, would_promote), lab=lab, seconds=time.time() - t0, gate=GATE,
                   exit_words=EXIT_WORDS, library=lib, research_trials=RESEARCH_TRIALS)
    write_report(st.p("report.md"), summary)
    log(f"improve done in {time.time() - t0:.0f}s: {len(results)} tries, {len(passers)} passed every gate, "
        f"{n_total} tries ever. Report: {st.p('report.md')}")
    return summary


def main(args) -> int:
    only = [x.strip() for x in args.only.split(",")] if args.only else None
    run(args.bars, args.state, max_tries=args.max_tries, only=only)
    return 0
