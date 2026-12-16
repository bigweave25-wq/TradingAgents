"""The improve loop: finds the planted edge, refuses noise, counts every try, shadow rules, rollback."""
import json
import os

import numpy as np
import pytest

from quant import improve
from quant.evaluate import deflated_sharpe
from quant.state import Ledger, LedgerError, read_json, write_json
from conftest import RUNS

QUIET = dict(runs=RUNS, log=lambda *a: None)


def test_bootstrap_and_gate(first_run):
    st, s = first_run
    champ = read_json(os.path.join(st, "champion.json"))
    assert champ["version"] == 1 and champ["status"] == "unproven" and len(champ["features"]) == 44
    tries = {t["id"]: t for t in s["tries"]}
    # the planted, real, lagged edge passes every gate and becomes the shadow (not the champion)
    assert tries["add:planted"]["passed"] and tries["add:planted"]["promoted"] == "shadow"
    sh = read_json(os.path.join(st, "shadow.json"))
    assert sh["status"] == "shadow" and "planted" in sh["features"] and sh["version"] == 2
    # pure noise is refused
    assert not tries["add:noise"]["passed"]
    assert not tries["add:noise"]["gates"]["paired_t"]["ok"] or not tries["add:noise"]["gates"]["dsr"]["ok"]
    # refitting the same recipe cannot be told apart from the champion in the walk-forward
    assert tries["refit"]["paired"]["identical"] and not tries["refit"]["passed"]
    rep = open(os.path.join(st, "report.md")).read()
    assert "planted" in rep and "Holdout" in rep and "shadow" in rep.lower()


def test_ledger_append_only_and_counted_in_dsr(state, bars):
    path = os.path.join(state, "tries.jsonl")
    before = open(path).read()
    n0 = len(before.splitlines())
    s = improve.run(bars[0], state, only=["add:noise", "lam:x3"], today="2025-12-08", **QUIET)
    after = open(path).read()
    assert after.startswith(before)  # nothing rewritten
    rows = Ledger(path).read()
    assert len(rows) == n0 + 2
    assert all(t["dsr"]["n_trials"] == n0 + 2 for t in s["tries"])
    # more tries -> a higher bar for the same evidence
    a = deflated_sharpe(0.5, 36, 0.0, 3.0, 2, 1 / 36)["dsr"]
    b = deflated_sharpe(0.5, 36, 0.0, 3.0, 200, 1 / 36)["dsr"]
    assert a > b
    # an edited past line is caught, and the run refuses to go on
    lines = after.splitlines()
    r = json.loads(lines[0])
    r["passed"] = True
    lines[0] = json.dumps(r, separators=(",", ":"))
    open(path, "w").write("\n".join(lines) + "\n")
    with pytest.raises(LedgerError):
        Ledger(path).read()
    with pytest.raises(LedgerError):
        improve.run(bars[0], state, max_tries=1, **QUIET)


def test_rotation_covers_every_challenger(first_run):
    champ = read_json(os.path.join(first_run[0], "champion.json"))
    allc = improve.challengers(champ, {})
    rows, seen = [], set()
    for run in range(int(np.ceil(len(allc) / 12))):
        picked = improve.choose(allc, rows, champ["version"], 12, 1)
        seen |= {c[0] for c in picked}
        rows += [dict(id=c[0], run=run, champion_version=champ["version"]) for c in picked]
    assert seen == {c[0] for c in allc}
    p1 = [c[0] for c in improve.choose(allc, [], 1, 12, 1)]
    p2 = [c[0] for c in improve.choose(allc, [dict(id="x", run=0, champion_version=1)], 1, 12, 1)]
    assert p1 != p2  # each run explores a different slice
    assert {c.split(":")[0] for c in p1} == {"refit", "add", "drop", "exit", "lam", "topk"}  # a mix of kinds


def _shift_since(state, name, days_back, bars_dates):
    f = read_json(os.path.join(state, name + ".json"))
    f["since"] = bars_dates[-1 - days_back]
    write_json(os.path.join(state, name + ".json"), f)
    return f


def test_shadow_becomes_champion_after_its_trial(state, bars):
    dates = bars[1]["dates"]
    old = _shift_since(state, "champion", 200, dates)
    _shift_since(state, "shadow", 200, dates)
    s = improve.run(bars[0], state, max_tries=0, today="2025-12-08", **QUIET)
    champ = read_json(os.path.join(state, "champion.json"))
    assert champ["version"] == 2 and champ["status"] == "proven" and "planted" in champ["features"]
    assert read_json(os.path.join(state, "previous.json"))["version"] == old["version"]
    assert not os.path.exists(os.path.join(state, "shadow.json"))
    assert s["shadow_check"]["settled_picks"] >= 40 and s["shadow_check"]["days"] >= 20


def test_shadow_waits_until_enough_days(state, bars):
    _shift_since(state, "shadow", 10, bars[1]["dates"])
    improve.run(bars[0], state, max_tries=0, **QUIET)
    assert read_json(os.path.join(state, "shadow.json"))["version"] == 2
    assert read_json(os.path.join(state, "champion.json"))["version"] == 1


def test_worse_shadow_is_dropped(state, bars):
    dates = bars[1]["dates"]
    _shift_since(state, "champion", 200, dates)
    sh = _shift_since(state, "shadow", 200, dates)
    sh["w"] = [-x for x in sh["w"]]  # a formula that picks the worst ideas
    write_json(os.path.join(state, "shadow.json"), sh)
    improve.run(bars[0], state, max_tries=0, **QUIET)
    assert not os.path.exists(os.path.join(state, "shadow.json"))
    assert read_json(os.path.join(state, "champion.json"))["version"] == 1


def test_drift_benches_and_rolls_back(state, bars):
    dates = bars[1]["dates"]
    os.remove(os.path.join(state, "shadow.json"))
    champ = _shift_since(state, "champion", 300, dates)
    prev = dict(champ, version=0, status="proven", note="the one before")
    write_json(os.path.join(state, "previous.json"), prev)
    champ["drift_floor_60"] = 50.0  # no real record can reach this: forces the check to fire
    write_json(os.path.join(state, "champion.json"), champ)
    s = improve.run(bars[0], state, max_tries=0, **QUIET)
    assert s["drift"]["benched"]
    assert read_json(os.path.join(state, "champion.json"))["version"] == 0
    assert read_json(os.path.join(state, "benched.json"))["status"] == "benched"
    assert "ROLLBACK" in open(os.path.join(state, "report.md")).read()


def test_drift_without_previous_stays_benched(state, bars):
    os.remove(os.path.join(state, "shadow.json"))
    champ = _shift_since(state, "champion", 300, bars[1]["dates"])
    champ["drift_floor_60"] = 50.0
    write_json(os.path.join(state, "champion.json"), champ)
    improve.run(bars[0], state, max_tries=0, **QUIET)
    assert read_json(os.path.join(state, "champion.json"))["status"] == "benched"
