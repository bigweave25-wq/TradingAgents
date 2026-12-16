"""Weekly review, monthly upgrades: challengers are tried and logged every week, but the formula in use
changes (promotion, adopted refit) at most once per 28 days. A drift rollback is always allowed."""
import os

from quant import cadence, improve
from quant.state import State, read_json, write_json
from conftest import RUNS

QUIET = dict(runs=RUNS, log=lambda *a: None)


def _shift_since(state, name, days_back, dates):
    f = read_json(os.path.join(state, name + ".json"))
    f["since"] = dates[-1 - days_back]
    write_json(os.path.join(state, name + ".json"), f)
    return f


def _qualifying_shadow(state, dates):
    """The planted-edge shadow, old enough to win its trial (as test_improve's promotion test sets up)."""
    _shift_since(state, "champion", 200, dates)
    _shift_since(state, "shadow", 200, dates)


def _report(state):
    return open(os.path.join(state, "report.md")).read()


def test_cadence_dates(tmp_path):
    st = State(str(tmp_path))
    assert cadence.change_due(st, "2026-01-05") and cadence.next_change(st, "2026-01-05") == "2026-01-05"
    cadence.mark(st, "2026-01-05", "promotion", 2, "x")
    assert not cadence.change_due(st, "2026-02-01")  # 27 days
    assert cadence.days_since(st, "2026-02-01") == 27
    assert cadence.next_change(st, "2026-02-01") == "2026-02-02"
    assert cadence.change_due(st, "2026-02-02")  # 28 days
    assert cadence.change_due(st, "2026-03-01") and cadence.next_change(st, "2026-03-01") == "2026-03-01"
    cadence.mark(st, "2026-02-02", "refit", 2)
    assert [h["kind"] for h in cadence.read(st)["history"]] == ["promotion", "refit"]
    assert cadence.last_change(st) == "2026-02-02"


def test_a_qualifying_shadow_waits_for_the_upgrade_day(state, bars):
    dates = bars[1]["dates"]
    _qualifying_shadow(state, dates)
    write_json(os.path.join(state, "cadence.json"),
               dict(last_change="2025-11-20", kind="promotion", version=1, history=[]))  # 18 days before
    s = improve.run(bars[0], state, max_tries=0, today="2025-12-08", **QUIET)
    # logged and judged, but the champion did not change
    assert read_json(os.path.join(state, "champion.json"))["version"] == 1
    assert read_json(os.path.join(state, "shadow.json"))["version"] == 2
    assert not os.path.exists(os.path.join(state, "previous.json"))
    assert s["shadow_check"]["p_better"] <= improve.SHADOW_P
    assert s["cadence"]["would_promote"]["date"] == "2025-12-18" and not s["cadence"]["due"]
    rep = _report(state)
    assert "would promote on 2025-12-18" in rep.lower() or "Would promote on 2025-12-18" in rep
    assert "once every 28 days" in rep
    # the first weekly run on or after the upgrade day promotes it, and starts the next wait
    s = improve.run(bars[0], state, max_tries=0, today="2025-12-18", **QUIET)
    champ = read_json(os.path.join(state, "champion.json"))
    assert champ["version"] == 2 and champ["status"] == "proven"
    assert not os.path.exists(os.path.join(state, "shadow.json"))
    c = read_json(os.path.join(state, "cadence.json"))
    assert c["last_change"] == "2025-12-18" and c["kind"] == "promotion" and c["version"] == 2
    assert s["cadence"]["next_change"] == "2026-01-15" and s["cadence"]["would_promote"] is None


def test_the_first_promotion_is_not_held_and_starts_the_clock(state, bars):
    _qualifying_shadow(state, bars[1]["dates"])
    assert not os.path.exists(os.path.join(state, "cadence.json"))
    improve.run(bars[0], state, max_tries=0, today="2025-12-08", **QUIET)
    assert read_json(os.path.join(state, "champion.json"))["version"] == 2
    assert read_json(os.path.join(state, "cadence.json"))["last_change"] == "2025-12-08"
    assert "would promote" not in _report(state).lower()


def test_a_drift_rollback_is_always_allowed_and_noted(state, bars):
    dates = bars[1]["dates"]
    os.remove(os.path.join(state, "shadow.json"))
    champ = _shift_since(state, "champion", 300, dates)
    write_json(os.path.join(state, "previous.json"), dict(champ, version=0, status="proven", note="the one before"))
    champ["drift_floors"] = [50.0] * 40  # forces the drift check to fire
    write_json(os.path.join(state, "champion.json"), champ)
    # the formula changed yesterday: an upgrade would have to wait, a rollback does not
    write_json(os.path.join(state, "cadence.json"),
               dict(last_change="2025-12-07", kind="promotion", version=1, history=[]))
    s = improve.run(bars[0], state, max_tries=0, today="2025-12-08", **QUIET)
    assert s["drift"]["benched"]
    assert read_json(os.path.join(state, "champion.json"))["version"] == 0
    rep = _report(state)
    assert "ROLLBACK" in rep and "Rollback allowed inside the monthly upgrade limit" in rep
    c = read_json(os.path.join(state, "cadence.json"))
    assert c["last_change"] == "2025-12-08" and c["kind"] == "rollback"
    assert cadence.CADENCE_DAYS == 28 and s["cadence"]["next_change"] == "2026-01-05"


def test_the_yearly_refit_waits_for_the_upgrade_day(state, bars):
    dates = bars[1]["dates"]
    os.remove(os.path.join(state, "shadow.json"))
    champ = read_json(os.path.join(state, "champion.json"))
    champ["trained_through"] = dates[-1 - improve.REFIT_EVERY_DAYS - 5]
    write_json(os.path.join(state, "champion.json"), champ)
    write_json(os.path.join(state, "cadence.json"),
               dict(last_change="2025-12-01", kind="promotion", version=1, history=[]))
    improve.run(bars[0], state, max_tries=0, today="2025-12-08", **QUIET)
    held = read_json(os.path.join(state, "champion.json"))
    assert held["trained_through"] == champ["trained_through"] and not held.get("refits")
    assert "Yearly refit is due but waits" in _report(state)
    assert read_json(os.path.join(state, "cadence.json"))["last_change"] == "2025-12-01"
    improve.run(bars[0], state, max_tries=0, today="2025-12-29", **QUIET)
    done = read_json(os.path.join(state, "champion.json"))
    assert done["trained_through"] == dates[-1] and done["refits"] == 1 and done["version"] == 1
    c = read_json(os.path.join(state, "cadence.json"))
    assert c["last_change"] == "2025-12-29" and c["kind"] == "refit"


def test_challengers_are_still_tried_and_logged_while_upgrades_wait(state, bars):
    _qualifying_shadow(state, bars[1]["dates"])
    write_json(os.path.join(state, "cadence.json"),
               dict(last_change="2025-12-01", kind="promotion", version=1, history=[]))
    n0 = len(State(state).ledger.read())
    s = improve.run(bars[0], state, only=["add:noise", "lam:x3"], today="2025-12-08", **QUIET)
    assert len(State(state).ledger.read()) == n0 + 2 and len(s["tries"]) == 2
