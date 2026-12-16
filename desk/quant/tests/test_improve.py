"""The improve loop: finds the planted edge, refuses noise, counts every try, shadow rules, rollback."""
import json
import os

import numpy as np
import pytest

from quant import improve
from quant.evaluate import DRIFT_ALPHA, deflated_sharpe, drift_alpha
from quant.state import Ledger, LedgerError, State, read_json, write_json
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
    # the very first tries already count the research's own comparisons on the same years
    assert all(t["dsr"]["n_trials"] == improve.RESEARCH_TRIALS + 3 for t in s["tries"])
    assert tries["add:planted"]["feature_fp"] and tries["add:noise"]["feature_fp"]
    # refitting the same recipe cannot be told apart from the champion in the walk-forward
    assert tries["refit"]["paired"]["identical"] and not tries["refit"]["passed"]
    rep = open(os.path.join(st, "report.md")).read()
    assert "planted" in rep and "Holdout" in rep and "shadow" in rep.lower()


def test_ledger_append_only_and_counted_in_dsr(state, bars):
    path = os.path.join(state, "tries.jsonl")
    before = open(path).read()
    n0 = len(before.splitlines())
    tries0 = len(improve.tries_of(Ledger(path).read()))
    assert tries0 == 3 and n0 == 4  # three tries and the line that made one of them the shadow
    s = improve.run(bars[0], state, only=["add:noise", "lam:x3"], today="2025-12-08", **QUIET)
    after = open(path).read()
    assert after.startswith(before)  # nothing rewritten
    rows = Ledger(path).read()
    assert len(rows) == n0 + 2
    # every try ever logged, this run's, and the research's own comparisons on the same years
    assert all(t["dsr"]["n_trials"] == improve.RESEARCH_TRIALS + tries0 + 2 for t in s["tries"])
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
    champ["drift_floors"] = [50.0] * 40  # no real record can reach this: forces the check to fire
    write_json(os.path.join(state, "champion.json"), champ)
    s = improve.run(bars[0], state, max_tries=0, **QUIET)
    assert s["drift"]["benched"] and s["drift"]["judged"][-1]["block"] == 1
    assert read_json(os.path.join(state, "champion.json"))["version"] == 0
    assert read_json(os.path.join(state, "benched.json"))["status"] == "benched"
    assert "ROLLBACK" in open(os.path.join(state, "report.md")).read()


def test_drift_without_previous_stays_benched(state, bars):
    os.remove(os.path.join(state, "shadow.json"))
    champ = _shift_since(state, "champion", 300, bars[1]["dates"])
    champ["drift_floors"] = [50.0] * 40
    write_json(os.path.join(state, "champion.json"), champ)
    improve.run(bars[0], state, max_tries=0, **QUIET)
    assert read_json(os.path.join(state, "champion.json"))["status"] == "benched"
    # The benched recipe was judged on this data: the same walk-forward evidence must not pass it straight
    # back in (refit is the champion's own recipe), so it is not a challenger until a year of new bars.
    bl = read_json(os.path.join(state, "blacklist.json"))
    assert len(bl) == 1 and bl[0]["key"] == improve.recipe_key(champ["recipe"])
    s = improve.run(bars[0], state, max_tries=50, **QUIET)
    assert "refit" not in {t["id"] for t in s["tries"]}
    with pytest.raises(SystemExit):
        improve.run(bars[0], state, only=["refit"], **QUIET)


def test_drift_judges_only_complete_picks(state, bars):
    """With a trend exit, the recent trades that have already ended are mostly the stop-outs while the
    winners are still running. Here the champion's last 60 settled picks average about -0.56R, yet every
    block of picks whose trades have all ended is above 0R: a floor of 0R must not bench it."""
    os.remove(os.path.join(state, "shadow.json"))
    champ = _shift_since(state, "champion", 300, bars[1]["dates"])
    champ["recipe"] = dict(champ["recipe"], exit="donch")
    champ["drift_floor_60"] = 0.0  # the floor's old name, for the run before this change
    champ["drift_floors"] = [0.0] * 40
    write_json(os.path.join(state, "champion.json"), champ)
    s = improve.run(bars[0], state, max_tries=0, **QUIET)
    assert not s["drift"]["benched"], s["drift"]
    assert [j["block"] for j in s["drift"]["judged"]] == [1, 2] and min(j["avg"] for j in s["drift"]["judged"]) > 0
    assert read_json(os.path.join(state, "champion.json"))["status"] == "unproven"


def test_drift_blocks_are_judged_once_with_an_alpha_budget(state, bars):
    """Each block of 60 complete picks is judged once; a later block faces a stricter floor, and the
    budgets add up to at most 5% however many weeks the champion is checked."""
    assert sum(drift_alpha(k) for k in range(1, 100_000)) <= DRIFT_ALPHA + 1e-9
    floors = read_json(os.path.join(state, "champion.json"))["drift_floors"]
    assert len(floors) == 40 and all(a >= b for a, b in zip(floors, floors[1:]))
    os.remove(os.path.join(state, "shadow.json"))
    _shift_since(state, "champion", 400, bars[1]["dates"])
    s1 = improve.run(bars[0], state, max_tries=0, **QUIET)
    n = len(s1["drift"]["judged"])
    assert n >= 2 and [j["block"] for j in s1["drift"]["judged"]] == list(range(1, n + 1))
    assert [j["floor"] for j in s1["drift"]["judged"]] == floors[:n]
    assert read_json(os.path.join(state, "champion.json"))["drift_blocks_judged"] == n
    # Next week, on the same bars: nothing new to judge, so no new look.
    s2 = improve.run(bars[0], state, max_tries=0, **QUIET)
    assert s2["drift"]["judged"] == [] and not s2["drift"]["benched"]


def test_a_shadow_no_better_than_the_champion_is_not_promoted(state, bars):
    """The same formula as the champion, in shadow: under 'mean >= 0' it took over (a coin flip at best);
    it must need clear evidence that it earns more."""
    dates = bars[1]["dates"]
    champ = _shift_since(state, "champion", 200, dates)
    write_json(os.path.join(state, "shadow.json"), dict(champ, version=2, status="shadow"))
    s = improve.run(bars[0], state, max_tries=0, **QUIET)
    assert read_json(os.path.join(state, "champion.json"))["version"] == 1
    assert s["shadow_check"]["p_better"] == 1.0 and s["shadow_check"]["paired_mean"] == 0.0
    # it is not dropped either: it is not worse; it waits for evidence or expires
    assert read_json(os.path.join(state, "shadow.json"))["version"] == 2


def test_shadow_compares_only_complete_picks(state, bars):
    dates = bars[1]["dates"]
    _shift_since(state, "champion", 200, dates)
    _shift_since(state, "shadow", 200, dates)
    s = improve.run(bars[0], state, max_tries=0, **QUIET)
    # fixed10 for both (out by the close of day t + 10): signal days up to 12 sessions before the last bar
    T = len(dates)
    assert s["shadow_check"]["complete_days"] == (T - 12) - (T - 1 - 200) + 1 == 190


def test_tries_are_written_as_they_are_judged(state, bars, monkeypatch):
    """A run that dies after two tries (a timeout, an exception) has already counted both."""
    path = os.path.join(state, "tries.jsonl")
    n0 = len(Ledger(path).read())
    real, calls = improve.evaluate, []

    def flaky(lab, recipe, **kw):
        calls.append(recipe)
        if len(calls) == 4:  # the champion, then three challengers: the third one fails
            raise RuntimeError("killed")
        return real(lab, recipe, **kw)

    monkeypatch.setattr(improve, "evaluate", flaky)
    with pytest.raises(RuntimeError):
        improve.run(bars[0], state, only=["add:noise", "lam:x0.3", "lam:x3"], **QUIET)
    rows = Ledger(path).read()
    assert len(rows) == n0 + 2 and [r["id"] for r in rows[-2:]] == ["add:noise", "lam:x0.3"]
    # each counted every try the run planned (three), so a crash can only over-count
    assert all(r["dsr"]["n_trials"] == improve.RESEARCH_TRIALS + 3 + 3 for r in rows[-2:])
    assert rows[-2]["feature_fp"] and read_json(os.path.join(state, "library.json"))["noise"]["tries"] == 2


def test_versions_are_never_reused(state, bars):
    """v2 promoted, then benched and rolled back to v1: the next shadow must not be v2 again."""
    dates = bars[1]["dates"]
    _shift_since(state, "champion", 200, dates)
    _shift_since(state, "shadow", 200, dates)
    improve.run(bars[0], state, max_tries=0, **QUIET)
    assert read_json(os.path.join(state, "champion.json"))["version"] == 2
    champ = _shift_since(state, "champion", 300, dates)
    champ["drift_floors"] = [50.0] * 40
    write_json(os.path.join(state, "champion.json"), champ)
    improve.run(bars[0], state, max_tries=0, **QUIET)
    assert read_json(os.path.join(state, "champion.json"))["version"] == 1
    assert read_json(os.path.join(state, "benched.json"))["version"] == 2
    st = State(state)
    assert improve.next_version(st, st.ledger.read()) == 3
    # even with benched.json gone, tries.jsonl remembers v2
    os.remove(os.path.join(state, "benched.json"))
    os.remove(os.path.join(state, "blacklist.json"))
    assert improve.next_version(st, st.ledger.read()) == 3
