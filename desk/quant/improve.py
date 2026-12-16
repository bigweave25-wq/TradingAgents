"""`python -m quant improve`: the weekly self-improvement loop.

1. Load the bars and the lab (cached).
2. No champion yet: fit the research formula and record it as version 1, status "unproven".
3. Shadow check: a challenger that passed every gate earlier is watched beside the champion on days
   neither had seen. After >= 20 trading days and >= 40 settled shadow picks that are not worse than the
   champion's picks on the same days, it becomes the champion (the old one is kept as previous.json).
4. Drift check: the champion's own last 60 settled picks against its walk-forward record. Below the 5th
   percentile of what the walk-forward says 60 trades should average: benched, and previous.json is
   restored if there is one.
5. Challengers (at most --max-tries, chosen by a seeded rotation, least-tried first) are judged with the
   same code as the champion. Every try goes into tries.jsonl, pass or fail.
6. The best challenger that passes EVERY gate becomes the shadow (never straight to champion).
7. report.md says what happened in plain English.
"""
from __future__ import annotations

import datetime as dt
import time

import numpy as np

from . import library
from .data import bars_dir_from, load_panel
from .evaluate import GATE, deflated_sharpe, evaluate, gate, paired, replay, subset, summarize
from .lab import Lab
from .model import fit
from .outcomes import CHALLENGER_EXITS, EXIT_WORDS
from .report import write_report
from .state import State

RESEARCH_RECIPE = dict(exit="donch", lam=0.01, topk=3)
SHADOW_MIN_DAYS, SHADOW_MIN_PICKS, SHADOW_MAX_DAYS = 20, 40, 250
DRIFT_PICKS = 60
RETIRE_AFTER = 3
REFIT_EVERY_DAYS = 252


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
                drift_floor_60=ev["drift_floor_60"], history=[])


def stats_of(ev: dict) -> dict:
    return dict(walk_forward=ev["wf"], holdout=ev["holdout"], bootstrap=ev["bootstrap"], random=ev["random"])


def challengers(champ: dict, lib: dict) -> list[tuple]:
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
    shadow_note, promoted_now = None, False
    if shadow:
        s_idx = day_index(lab, shadow["since"])
        days = lab.T - 1 - s_idx
        a, b = replay(lab, shadow, s_idx), replay(lab, champ, s_idx)
        a_s, b_s = subset(a, a["settled"]), subset(b, b["settled"])
        pr = paired(lab, a_s, b_s)
        n_set = int(a["settled"].sum())
        shadow_note = dict(days=days, settled_picks=n_set, paired_mean=pr["mean"], paired_days=pr["days"],
                           shadow_avg=float(a_s["net"].mean()) if n_set else None,
                           champion_avg=float(b_s["net"].mean()) if len(b_s["net"]) else None)
        if days >= SHADOW_MIN_DAYS and n_set >= SHADOW_MIN_PICKS:
            if pr["days"] >= 1 and pr["mean"] >= 0:
                old = champ
                champ = dict(shadow, status="proven", promoted=today)
                champ["history"] = (old.get("history") or []) + [dict(date=today, event=f"v{old['version']} replaced by v{shadow['version']}", why="shadow record not worse than the champion")]
                st.put("previous", old)
                st.put("champion", champ)
                st.remove("shadow")
                promoted_now = True
                for f in old["recipe"]["features"]:
                    if f not in champ["recipe"]["features"]:
                        lib.setdefault(f, {})["status"] = "retired"
                        lib[f]["note"] = f"dropped by v{champ['version']}"
                events.append(f"Shadow v{shadow['version']} became the champion: over {days} trading days its "
                              f"{n_set} settled picks averaged {shadow_note['shadow_avg']:+.2f}R, not worse than the "
                              f"champion's picks on the same days (difference {pr['mean']:+.3f}R a day). "
                              f"The old champion v{old['version']} is kept as previous.json for rollback.")
            else:
                st.remove("shadow")
                events.append(f"Shadow v{shadow['version']} was dropped: over {days} trading days its picks did "
                              f"worse than the champion's on the same days ({pr['mean']:+.3f}R a day).")
            shadow = None
        elif days > SHADOW_MAX_DAYS:
            st.remove("shadow")
            events.append(f"Shadow v{shadow['version']} expired: {days} trading days without "
                          f"{SHADOW_MIN_PICKS} settled picks.")
            shadow = None
        else:
            events.append(f"Shadow v{shadow['version']} is still being watched: {days} of {SHADOW_MIN_DAYS} trading "
                          f"days, {n_set} of {SHADOW_MIN_PICKS} settled picks so far.")

    # ---- 3. drift check -----------------------------------------------------------------------------------
    drift = None
    if promoted_now:
        events.append("Drift check skipped: the new champion's shadow trial was this run's check.")
    elif not bootstrapped:
        c_idx = day_index(lab, champ["since"])
        live = replay(lab, champ, c_idx)
        ls = subset(live, live["settled"])
        n = len(ls["net"])
        floor = champ.get("drift_floor_60")
        if n >= DRIFT_PICKS and floor is not None:
            last = np.argsort(ls["t"], kind="stable")[-DRIFT_PICKS:]
            avg = float(ls["net"][last].mean())
            drift = dict(picks=n, last60_avg=avg, floor=floor, benched=avg < floor)
            if avg < floor:
                prev = st.get("previous")
                benched = dict(champ, status="benched", benched=today)
                st.put("benched", benched)
                if prev:
                    champ = dict(prev, status=prev.get("status", "proven"), restored=today, since=session)
                    champ["history"] = (prev.get("history") or []) + [dict(date=today, event=f"restored after v{benched['version']} was benched")]
                    st.put("champion", champ)
                    st.remove("previous")
                    events.append(f"ROLLBACK: champion v{benched['version']}'s last {DRIFT_PICKS} settled picks averaged "
                                  f"{avg:+.2f}R, below the {floor:+.2f}R its walk-forward says should happen only 5% "
                                  f"of the time. It is benched; v{champ['version']} (previous.json) is the champion again.")
                else:
                    champ = benched
                    st.put("champion", champ)
                    events.append(f"BENCHED: champion v{benched['version']}'s last {DRIFT_PICKS} settled picks averaged "
                                  f"{avg:+.2f}R, below its {floor:+.2f}R floor. There is no previous champion to "
                                  f"restore, so it stays benched: treat its picks as untrusted until a challenger "
                                  f"passes the gates.")
            else:
                events.append(f"Drift check passed: the champion's last {DRIFT_PICKS} settled picks averaged {avg:+.2f}R "
                              f"(floor {floor:+.2f}R).")
        else:
            drift = dict(picks=n, floor=floor)
            events.append(f"Drift check: {n} of {DRIFT_PICKS} settled live picks so far, not enough to judge.")

    # ---- 4. the champion's honest numbers, same code as every challenger ------------------------------------
    champ_ev = evaluate(lab, champ["recipe"], runs=runs)
    champ["stats"] = stats_of(champ_ev)
    champ["stats"]["evaluated"] = today
    champ["bands"], champ["drift_floor_60"] = champ_ev["bands"], champ_ev["drift_floor_60"]
    live = replay(lab, champ, day_index(lab, champ["since"]))
    champ["stats"]["live"] = summarize(lab, subset(live, live["settled"])) | dict(open_picks=int((~live["settled"]).sum()))

    # Scheduled refit: the walk-forward tested "refit once a year on everything so far"; do the same live.
    tt_idx = day_index(lab, champ["trained_through"])
    if (lab.T - 1 - tt_idx) >= REFIT_EVERY_DAYS and champ["status"] != "benched" and shadow is None:
        new = make_formula(lab, champ["recipe"], champ_ev, champ["version"], champ["status"], champ.get("note", ""), today)
        new["history"] = (champ.get("history") or []) + [dict(date=today, event="yearly refit, same recipe")]
        new["refits"] = champ.get("refits", 0) + 1
        champ = new
        events.append(f"Yearly refit: the champion's weights were refitted on every settled trade through {session} "
                      f"(same recipe; this is the schedule the walk-forward tested). Its live record restarts today.")
    st.put("champion", champ)

    # ---- 5. challengers ----------------------------------------------------------------------------------------
    all_ch = challengers(champ, lib)
    if only:
        picked = [c for c in all_ch if c[0] in only]
        missing = set(only) - {c[0] for c in picked}
        if missing:
            raise SystemExit(f"unknown challenger(s): {', '.join(sorted(missing))}")
    else:
        picked = choose(all_ch, ledger_rows, champ["version"], max_tries, seed)
    results = []
    for cid, words, rec in picked:
        tt = time.time()
        ev = evaluate(lab, rec, runs=runs)
        pr = paired(lab, ev["trades"], champ_ev["trades"])
        results.append((cid, words, rec, ev, pr))
        log(f"  {cid}: avg {ev['wf'].get('avg', float('nan')):+.3f}R vs champion {champ_ev['wf'].get('avg', float('nan')):+.3f}R, "
            f"paired {pr['mean']:+.3f} t {pr['t']:.2f} ({time.time() - tt:.1f}s)")
    n_total = len(ledger_rows) + len(results)
    srs = [r["paired"]["sr"] for r in ledger_rows if r.get("paired", {}).get("sr") is not None and not r.get("paired", {}).get("identical")]
    srs += [pr["sr"] for *_, pr in results if not pr.get("identical")]
    passers = []
    for i, (cid, words, rec, ev, pr) in enumerate(results):
        var_sr = max(float(np.var(srs, ddof=1)) if len(srs) >= 2 else 0.0, 1.0 / max(pr["months"], 1))
        d = deflated_sharpe(pr["sr"], pr["months"], pr["skew"], pr["kurt"], n_total, var_sr)
        g = gate(ev, champ_ev, pr, d)
        ok = all(x["ok"] for x in g.values())
        entry = dict(date=today, run=run_id, session=session, id=cid, change=words, champion_version=champ["version"],
                     recipe=dict(rec, n_features=len(rec["features"])),
                     walk_forward=ev["wf"], holdout=ev["holdout"], bootstrap=ev["bootstrap"], random=ev["random"],
                     paired=pr, dsr=dict(d, n_trials=n_total, var_sr=var_sr), gates=g, passed=ok, promoted=None)
        results_entry = dict(entry=entry, rec=rec, ev=ev)
        if ok:
            passers.append(results_entry)
        results[i] = results_entry
        if cid.startswith("add:"):
            f = cid[4:]
            li = lib.setdefault(f, {})
            li["tries"] = li.get("tries", 0) + 1
            if not ok:
                li["fails"] = li.get("fails", 0) + 1
                if li["fails"] >= RETIRE_AFTER:
                    li["status"] = "retired"
                    li["note"] = f"failed its add test {li['fails']} times"
    best = max(passers, key=lambda r: r["entry"]["paired"]["t"]) if passers else None
    new_shadow = None
    if best is not None:
        if shadow is None:
            v = max(champ["version"], (st.get("previous") or {}).get("version", 0)) + 1
            new_shadow = make_formula(lab, best["rec"], best["ev"], v, "shadow", best["entry"]["change"], today)
            new_shadow["from_try"] = best["entry"]["id"]
            st.put("shadow", new_shadow)
            best["entry"]["promoted"] = "shadow"
            events.append(f"Challenger '{best['entry']['change']}' passed every gate and is now shadow v{v}: it will be "
                          f"scored beside the champion and takes over only after {SHADOW_MIN_DAYS} trading days and "
                          f"{SHADOW_MIN_PICKS} settled picks that are not worse than the champion's.")
        else:
            best["entry"]["promoted"] = "waiting: a shadow is already being watched"
            events.append(f"Challenger '{best['entry']['change']}' passed every gate, but shadow v{shadow['version']} "
                          f"is still being watched; it will have to pass again later.")
    for r in results:
        st.ledger.append(r["entry"])
    st.put("library", lib)
    summary = dict(today=today, session=session, champion=champ, shadow=new_shadow or shadow, events=events,
                   tries=[r["entry"] for r in results], total_tries=n_total, champion_eval=champ_ev,
                   drift=drift, shadow_check=shadow_note, lab=lab, seconds=time.time() - t0, gate=GATE,
                   exit_words=EXIT_WORDS, library=lib)
    write_report(st.p("report.md"), summary)
    log(f"improve done in {time.time() - t0:.0f}s: {len(results)} tries, {len(passers)} passed every gate, "
        f"{n_total} tries ever. Report: {st.p('report.md')}")
    return summary


def main(args) -> int:
    only = [x.strip() for x in args.only.split(",")] if args.only else None
    run(args.bars, args.state, max_tries=args.max_tries, only=only)
    return 0
