"""The bridge fixes of 2026-12-16: floors, per-mode ledgers, account-sized tickets, half size, IBKR's day trades,
mode-tagged mismatches, target 1's commission, the market calendar, the open's grace, late tickets and an
honest dry run. Each test here failed before its fix."""

from __future__ import annotations

import json
import sys
from datetime import datetime
from pathlib import Path
from types import SimpleNamespace
from zoneinfo import ZoneInfo

import pytest

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent))

from fakes import FakeBroker  # noqa: E402
from ibkr_bridge.cycle import Alerts, run_cycle  # noqa: E402
from ibkr_bridge.guards import high_key, money_hold  # noqa: E402
from ibkr_bridge.model import Quote  # noqa: E402
from ibkr_bridge.settings import load_settings  # noqa: E402
from ibkr_bridge.state import State  # noqa: E402
from ibkr_bridge.tickets import load_from_json, parse_ticket  # noqa: E402

NY = ZoneInfo("America/New_York")
SESSION = "2026-12-16"
FIXTURE = HERE / "desk_tickets.json"


def at(hh: int, mm: int, day: str = SESSION) -> datetime:
    y, m, d = (int(x) for x in day.split("-"))
    return datetime(y, m, d, hh, mm, tzinfo=NY)


@pytest.fixture
def settings(tmp_path):
    cfg = {
        "desk_db": str(tmp_path / "desk.db"),
        "desk_config": str(HERE.parent.parent / "config" / "desk.json"),
        "state_db": str(tmp_path / "broker.db"),
        "limits": {"allow_short": True},
    }
    p = tmp_path / "settings.json"
    p.write_text(json.dumps(cfg))
    return load_settings(p)


def settings_with(tmp_path, extra: dict):
    cfg = {
        "desk_db": str(tmp_path / "desk.db"),
        "desk_config": str(HERE.parent.parent / "config" / "desk.json"),
        "state_db": str(tmp_path / "broker.db"),
        **extra,
    }
    p = tmp_path / "settings.json"
    p.write_text(json.dumps(cfg))
    return load_settings(p)


@pytest.fixture
def tickets():
    ts, problems = load_from_json(FIXTURE, SESSION)
    assert problems == []
    return ts


def on_day(t, day: str, out_by: str | None = None):
    """The same ticket for another session."""
    raw = json.loads(json.dumps(t.raw))
    raw["timeLimit"]["session"] = day
    if out_by:
        raw["timeLimit"]["outBy"] = out_by
    return parse_ticket(raw)


def ledger(settings) -> State:
    """This mode's ledger: paper's state_db, or live's own file."""
    return State(settings.state_path(), mode=settings["mode"]) if hasattr(settings, "state_path") else \
        State(settings.path("state_db"))


def state_at(path, mode):
    """A ledger that tags its events with `mode` (older code had no tag)."""
    try:
        return State(path, mode=mode)
    except TypeError:
        return State(path)


def live_path(s):
    return s.state_path() if hasattr(s, "state_path") else s.path("state_db")


def cycle(broker, settings, tickets, when, send=True, kill=False, account="DU1", sent=None):
    state = ledger(settings)
    try:
        notify = sent.append if sent is not None else (lambda _t: None)
        return run_cycle(broker, state, settings, tickets, account, when, send=send, kill=kill, notify=notify,
                         alert=Alerts(notify, "[T]"))
    finally:
        state.close()


def money(settings, state, netliq, account="U1", send=True, session="2026-12-17"):
    b = FakeBroker()
    b.netliq = netliq
    p = SimpleNamespace(broker=b, account=account, state=state, settings=settings, send=send, session=session)
    return money_hold(p)


# --- 1. floors: the larger wins, so live can tighten them and never loosen them ---------------------------------


def test_a_live_floor_can_be_tightened(tmp_path):
    s = settings_with(tmp_path, {"mode": "live", "live": {"min_net_liquidation_pct_of_high": 80}})
    state = ledger(s)
    assert money(s, state, 1_500.0) is None  # the high is $1,500
    state.forget_prefix("netliq:")
    held = money(s, state, 1_199.0)
    assert held and "under the $1,200 floor (80% of its $1,500 high)" in held
    state.close()


def test_a_dollar_floor_under_limits_applies_live_too(tmp_path):
    s = settings_with(tmp_path, {"mode": "live", "limits": {"min_net_liquidation": 1_000}})
    assert s.floor("min_net_liquidation") == 1_000 and s.limit("min_net_liquidation") == 1_000
    state = ledger(s)
    held = money(s, state, 990.0)
    assert held and "under the $1,000 floor (the fixed floor)" in held
    state.close()


def test_live_cannot_lower_a_floor_and_a_blank_one_is_not_set(tmp_path):
    s = settings_with(tmp_path, {"mode": "live", "live": {"min_net_liquidation": 3_000,
                                                          "min_net_liquidation_pct_of_high": 50}})
    assert s.floor("min_net_liquidation") == 3_000
    assert s.floor("min_net_liquidation_pct_of_high") == 75  # 50 live does not loosen the 75 in limits
    s = settings_with(tmp_path, {"mode": "live", "live": {"min_net_liquidation": None}})
    assert s.floor("min_net_liquidation") == 0
    state = ledger(s)
    assert money(s, state, 1_500.0) is None  # no TypeError, no close-only
    state.close()


def test_paper_still_has_its_fixed_2000_floor(settings):
    assert settings.floor("min_net_liquidation") == 2_000


def test_live_never_sends_more_than_3_tickets_a_day(tmp_path):
    s = settings_with(tmp_path, {"mode": "live", "limits": {"max_new_tickets_per_day": 5},
                                 "live": {"max_new_tickets_per_day": 5}})
    assert s.limit("max_new_tickets_per_day") == 3
    s = settings_with(tmp_path, {"mode": "live"})
    assert s.limit("max_new_tickets_per_day") == 1  # the default stays 1
    s = settings_with(tmp_path, {"mode": "live", "live": {"max_new_tickets_per_day": 3}})
    assert s.limit("max_new_tickets_per_day") == 3


# --- 2. paper and live keep their own day start, ledger and caps ---------------------------------------------


def test_a_paper_pass_then_a_live_pass_on_the_same_day_do_not_share_the_day_start(settings):
    state = State(settings.path("state_db"))
    assert money(settings, state, 50_000.0, account="DU1") is None  # paper, the same session
    settings.data["mode"] = "live"
    assert money(settings, state, 1_500.0, account="U1") is None  # not "down 97% today"
    state.close()


def test_the_old_shared_day_start_is_read_once_and_only_when_it_fits_the_account(settings):
    state = State(settings.path("state_db"))
    state.first_value("netliq:2026-12-17", 100_000.0)  # written before the key named the mode and account
    held = money(settings, state, 97_000.0, account="DU1")
    assert held and "down 3.0% today" in held  # the morning's value survives the upgrade
    assert state.stored_value("netliq:2026-12-17") is None  # read once, then gone
    state.first_value("netliq:2026-12-17", 50_000.0)
    settings.data["mode"] = "live"
    assert money(settings, state, 1_500.0, account="U1") is None  # $50,000 is not a $1,500 account's start
    state.close()


def test_live_keeps_its_own_ledger_so_paper_sends_do_not_use_up_live_caps(tmp_path, tickets):
    s = settings_with(tmp_path, {"limits": {"allow_short": True}})
    b = FakeBroker()
    b.opens.update({"AAPL": 100.0, "TSLA": 100.4})
    cycle(b, s, tickets[:1], at(9, 0))  # paper sends AAPL
    s.data["mode"] = "live"
    assert live_path(s) != s.path("state_db")
    live = FakeBroker()
    live.netliq = live.available = 20_000.0
    cycle(live, s, tickets[1:], at(9, 0), account="U1")
    assert [p[0] for p in live.placed] == [tickets[1].id]  # the 1 live ticket a day is still free


def test_a_live_ledger_on_the_paper_file_is_refused(tmp_path):
    with pytest.raises(ValueError, match="live keeps its own"):
        settings_with(tmp_path, {"mode": "live", "live": {"state_db": str(tmp_path / "broker.db")}})


def test_day_totals_count_one_mode_and_account(settings, tickets):
    state = State(settings.path("state_db"))
    state.record_sent(tickets[0], "DU1", "paper", "{}")
    assert state.day_totals(SESSION, "live", "U1") == (0, 0.0)
    assert state.day_totals(SESSION, "paper", "DU1")[0] == 1
    state.close()


# --- 3. each ticket fits the account: 10% of NetLiquidation, 90% of AvailableFunds --------------------------


def test_a_ticket_is_cut_to_10pct_of_the_accounts_netliq(settings, tickets):
    b = FakeBroker()
    b.netliq = b.available = 10_000.0
    sent = []
    cycle(b, settings, tickets[:1], at(9, 0), sent=sent)
    (_, brackets, _), = b.placed
    assert sum(br.entry.quantity for br in brackets) == 9  # $1,000 buys 9 shares at $100.50, not 25
    assert any("10% of the account's $10,000 NetLiquidation" in m for m in sent)


def test_a_1500_live_account_sends_1_share_of_a_100_stock(tmp_path, tickets):
    s = settings_with(tmp_path, {"mode": "live"})
    b = FakeBroker()
    b.netliq = b.available = 1_500.0
    cycle(b, s, tickets[:1], at(9, 0), account="U1")
    (_, brackets, _), = b.placed
    assert sum(br.entry.quantity for br in brackets) == 1  # $150 is 10% of $1,500


def test_a_ticket_is_cut_to_90pct_of_available_funds_less_working_entries(tickets, settings):
    from ibkr_bridge.sizing import Room, fit_to_caps

    fit = fit_to_caps(tickets[0], settings, Room(100_000.0, 1_000.0))
    assert fit.ticket.quantity == 8  # $900 / $100.50
    assert "AvailableFunds" in fit.note
    fit = fit_to_caps(tickets[0], settings, Room(100_000.0, 1_000.0, working=500.0))
    assert fit.ticket.quantity == 3  # $400 left after $500 of entries still working


def test_under_1_share_or_no_available_funds_is_skipped_with_the_reason(tickets, settings):
    from ibkr_bridge.sizing import Room, fit_to_caps

    fit = fit_to_caps(tickets[0], settings, Room(900.0, 900.0))
    assert fit.ticket is None and "not even 1 share fits 10% of the account's $900 NetLiquidation" in fit.note
    fit = fit_to_caps(tickets[0], settings, Room(100_000.0, None))
    assert fit.ticket is None and "AvailableFunds" in fit.note


def test_the_account_caps_never_grow_a_ticket(tickets, settings):
    from ibkr_bridge.sizing import Room, fit_to_caps

    assert fit_to_caps(tickets[0], settings, Room(1_000_000.0, 1_000_000.0)).ticket is tickets[0]


# --- 4. half size 20% under the high --------------------------------------------------------------------------


def test_half_size_when_the_account_is_20pct_under_its_high(settings, tickets):
    state = State(settings.path("state_db"))
    state.high_value(high_key("paper", "DU1"), 100_000.0)
    state.close()
    b = FakeBroker()
    b.netliq = b.available = 79_000.0  # 21% under the high: still over the 75% floor
    sent = []
    cycle(b, settings, tickets[:1], at(9, 0), sent=sent)
    (_, brackets, _), = b.placed
    assert sum(br.entry.quantity for br in brackets) == 12  # half of 25
    assert any("half size" in m and "21% under its $100,000 high" in m for m in sent)


def test_full_size_above_the_half_size_line(settings, tickets):
    state = State(settings.path("state_db"))
    state.high_value(high_key("paper", "DU1"), 100_000.0)
    state.close()
    b = FakeBroker()
    b.netliq = b.available = 81_000.0
    cycle(b, settings, tickets[:1], at(9, 0))
    (_, brackets, _), = b.placed
    assert sum(br.entry.quantity for br in brackets) == 25


def test_half_of_one_share_is_skipped(tickets, settings):
    from ibkr_bridge.sizing import fit_to_caps

    one = parse_ticket({**tickets[0].raw, "quantity": 1,
                        "targets": [{"price": 104.9, "quantity": 0}, {"price": 107.3, "quantity": 1}]})
    fit = fit_to_caps(one, settings, half="half size: test")
    assert fit.ticket is None and "under 1 share" in fit.note


def twenty_dollar(tickets, quantity=75):
    """The fixture ticket moved to a $20 stock (far end $20, stop $19.20, targets $21.60 and $22.40)."""
    first = quantity // 2
    return parse_ticket({**tickets[0].raw, "quantity": quantity, "entry": {"at": "open", "low": 19.9, "high": 20.0},
                         "stop": 19.2, "riskDollars": round(quantity * 0.8, 2),
                         "targets": [{"price": 21.6, "quantity": first}, {"price": 22.4, "quantity": quantity - first}]})


def test_half_size_halves_what_the_10pct_cap_allows_on_the_small_live_account(tmp_path, tickets):
    # Live, high $1,500, NetLiquidation $1,190: 20.7% under the high (half size) and above the 75% floor.
    # 10% of $1,190 is $119: 5 shares of a $20 stock at full size, so half size is 2, not 5.
    from ibkr_bridge.guards import half_size
    from ibkr_bridge.sizing import Room, fit_to_caps

    s = settings_with(tmp_path, {"mode": "live"})
    state = ledger(s)
    state.high_value(high_key("live", "U1"), 1_500.0)
    b = FakeBroker()
    b.netliq = 1_190.0
    p = SimpleNamespace(broker=b, account="U1", state=state, settings=s, send=True, session=SESSION)
    why = half_size(p, 1_190.0)
    state.close()
    assert why and "half size" in why
    t = twenty_dollar(tickets)
    room = Room(1_190.0, 1_190.0)
    assert fit_to_caps(t, s, room).ticket.quantity == 5
    fit = fit_to_caps(t, s, room, why)
    assert fit.ticket is not None and fit.ticket.quantity == 2, fit.note
    assert "half size" in fit.note and "NetLiquidation" in fit.note


def test_half_size_halves_what_the_live_2000_cap_allows(tmp_path, tickets):
    from ibkr_bridge.sizing import Room, fit_to_caps

    s = settings_with(tmp_path, {"mode": "live"})
    big = parse_ticket({**tickets[0].raw, "quantity": 200,
                        "targets": [{"price": 104.9, "quantity": 100}, {"price": 107.3, "quantity": 100}]})
    room = Room(79_000.0, 79_000.0)
    assert fit_to_caps(big, s, room).ticket.quantity == 19  # $2,000 / $100.50
    assert fit_to_caps(big, s, room, "half size: test").ticket.quantity == 9


def test_half_of_a_one_share_cap_is_skipped(tmp_path, tickets):
    from ibkr_bridge.sizing import Room, fit_to_caps

    s = settings_with(tmp_path, {"mode": "live"})
    fit = fit_to_caps(twenty_dollar(tickets), s, Room(300.0, 300.0), "half size: test")  # 10% = $30: 1 share
    assert fit.ticket is None and "half of 1 share(s) is under 1 share" in fit.note


# --- 5. IBKR's DayTradesRemaining ---------------------------------------------------------------------------


def test_no_new_ticket_when_ibkr_reports_no_day_trades_left(settings, tickets):
    b = FakeBroker()
    b.day_trades = 0.0
    lines = cycle(b, settings, tickets, at(9, 0))
    assert b.placed == [] and any("0 day trade(s) remaining" in line for line in lines)


def test_unlimited_or_unknown_day_trades_do_not_block(settings, tickets):
    b = FakeBroker()
    b.day_trades = -1.0
    cycle(b, settings, tickets[:1], at(9, 0))
    assert len(b.placed) == 1
    b2 = FakeBroker()
    b2.day_trades = None
    lines = cycle(b2, settings, tickets[1:], at(9, 0))
    assert len(b2.placed) == 1 and any("did not report DayTradesRemaining" in line for line in lines)
    state = State(settings.path("state_db"))
    assert any("DayTradesRemaining" in r["text"] for r in state.db.execute("SELECT text FROM events WHERE kind = 'note'"))
    state.close()


def test_a_ticket_still_open_today_keeps_the_last_day_trade(settings, tickets):
    b = FakeBroker()
    b.day_trades = 1.0
    b.opens.update({"AAPL": 100.0, "TSLA": 100.4})
    lines = cycle(b, settings, tickets, at(9, 0))
    assert [p[0] for p in b.placed] == [tickets[0].id]  # AAPL may use the 1 left; TSLA waits
    assert any("1 of today's tickets are still open" in line for line in lines)


# --- 6. a live mismatch does not lock live through the paper record -------------------------------------------


def test_only_paper_mismatches_count_for_the_live_unlock(tmp_path):
    db = tmp_path / "broker.db"
    live = State(db, mode="live")
    live.log("mismatch", "out-by close refused (live)")
    live.close()
    paper = State(db, mode="paper")
    assert paper.mismatch_times(mode="paper") == []
    paper.log("mismatch", "a paper one")
    assert len(paper.mismatch_times(mode="paper")) == 1
    paper.close()


def test_the_live_unlock_reads_only_paper_mismatches(tmp_path, monkeypatch):
    """A live pass that refused an out-by close logged a mismatch; the next morning the clean paper record
    still unlocks live. A paper mismatch still locks it."""
    import ibkr_bridge.__main__ as cli
    import ibkr_bridge.ib as ib
    from ibkr_bridge.settings import LIVE_PHRASE

    s = settings_with(tmp_path, {"mode": "live", "live": {"enabled": True, "account": "U1"}, "telegram": False})
    paper = state_at(s.path("state_db"), "paper")
    body = json.loads(FIXTURE.read_text())[0]
    for d in range(1, 11):
        t = parse_ticket({**body, "id": f"t{d}", "timeLimit": {**body["timeLimit"], "session": f"2026-12-{d:02d}"}})
        paper.record_sent(t, "DU1", "paper", json.dumps(t.raw))
        paper.update(t.id, status="done", filled=25, exits="close" if d == 1 else "target")
    paper.close()
    live = state_at(live_path(s), "live")
    live.log("mismatch", "out-by close refused: the account holds a different amount")
    live.close()

    def fake(*_a, **_k):
        b = FakeBroker()
        b.accounts = ["U1"]
        return b

    monkeypatch.setattr(ib, "IbBroker", fake)
    monkeypatch.setenv("IBKR_LIVE_CONFIRM", LIVE_PHRASE)
    path = str(s.root / "settings.json")
    assert cli.main(["cycle", "--settings", path]) == 0
    paper = state_at(s.path("state_db"), "paper")
    paper.log("mismatch", "a paper mismatch")
    paper.close()
    assert cli.main(["cycle", "--settings", path]) == 3  # EXIT_REFUSED


# --- 7. target 1's commission ------------------------------------------------------------------------------


def test_the_cost_check_uses_target_1s_own_shares_and_ibkrs_1pct_cap(settings):
    from ibkr_bridge.sizing import reward_problem

    t = parse_ticket({
        "id": "t", "alertId": "a", "proposalId": "2026-12-15:X:r@1", "symbol": "XYZ", "side": "long",
        "action": "buy", "quantity": 3, "entry": {"at": "open", "low": 399.5, "high": 400.0}, "stop": 390.0,
        "targets": [{"price": 403.5, "quantity": 2}, {"price": 410.0, "quantity": 1}],
        "timeLimit": {"after": "2026-12-15", "session": SESSION, "outBy": "13:45", "timezone": "MT"},
    })
    # Target 1's bracket is 2 shares: $1 an order is $0.50 a share, a $1.40 round trip; $3.50 clears 2x.
    assert reward_problem(t, settings) is None
    cheap = parse_ticket({**t.raw, "entry": {"at": "open", "low": 49.9, "high": 50.0}, "stop": 48.0,
                          "quantity": 1, "targets": [{"price": 51.2, "quantity": 1}, {"price": 52.0, "quantity": 0}]})
    # One $50 share: 1% of the order is $0.50, so the round trip is $1.05 and $1.20 does not clear 2x ($2.10).
    why = reward_problem(cheap, settings)
    assert why and "$1.05 round-trip" in why


# --- 8. the market calendar: holidays and early closes -----------------------------------------------------


def test_the_calendar_knows_holidays_and_early_closes():
    from datetime import time

    from ibkr_bridge import calendar as cal

    assert cal.close_ny("2026-12-24") == time(13, 0)
    assert cal.close_ny("2027-11-26") == time(13, 0)
    assert cal.close_ny("2028-07-03") == time(13, 0)
    assert cal.close_ny("2026-12-16") == time(16, 0)
    for closed in ("2026-12-25", "2027-07-05", "2027-12-24", "2028-04-14", "2026-12-19"):
        assert not cal.is_trading_day(closed)
    assert cal.is_trading_day("2027-12-31")  # New Year's Day 2028 is a Saturday: no Friday holiday
    assert cal.close_ny("2027-07-02") == time(16, 0)  # July 3 is a Saturday: no early close


def test_early_close_cutoff_and_out_by_in_desk_time_across_the_clock_changes():
    from datetime import time

    from ibkr_bridge import calendar as cal

    mt = "America/Denver"
    assert cal.entry_cutoff("2026-12-24", time(13, 30), mt) == time(10, 30)  # 12:30 ET
    assert cal.out_by("2026-12-24", time(13, 45), mt) == time(10, 45)  # 12:45 ET
    assert cal.out_by("2026-12-24", time(10, 0), mt) == time(10, 0)  # an earlier out-by stays
    assert cal.entry_cutoff("2027-11-26", time(13, 30), mt) == time(10, 30)
    assert cal.out_by("2028-07-03", time(13, 45), mt) == time(10, 45)  # summer time
    for normal in ("2027-03-15", "2027-11-08", "2026-12-16"):  # the days after both clock changes
        assert cal.entry_cutoff(normal, time(13, 30), mt) == time(13, 30)
        assert cal.out_by(normal, time(13, 45), mt) == time(13, 45)
    assert cal.watchdog_from("2026-12-24") == time(12, 50) and cal.watchdog_from("2026-12-16") == time(15, 50)
    assert cal.watchdog_from("2026-12-25") is None


def test_nothing_is_sent_on_a_holiday(settings, tickets):
    b = FakeBroker()
    xmas = [on_day(t, "2026-12-25") for t in tickets]
    lines = cycle(b, settings, xmas, at(9, 0, "2026-12-25"))
    assert b.placed == [] and any("market is closed today (Christmas)" in line for line in lines)


def test_on_an_early_close_day_sending_stops_30_minutes_before_the_close(settings, tickets):
    b = FakeBroker()
    eve = [on_day(t, "2026-12-24") for t in tickets[:1]]
    cycle(b, settings, eve, at(12, 31, "2026-12-24"))
    assert b.placed == []  # 12:31 ET is past the 12:30 ET (10:30 MT) cutoff
    cycle(b, settings, eve, at(12, 29, "2026-12-24"))
    assert len(b.placed) == 1


def test_on_an_early_close_day_the_out_by_close_runs_before_the_close(settings, tickets):
    b = FakeBroker()
    b.opens["AAPL"] = 100.0
    eve = on_day(tickets[0], "2026-12-24", out_by="13:45")  # even a ticket that says 13:45 MT
    cycle(b, settings, [eve], at(9, 0, "2026-12-24"))
    b.fill(eve.id, "e1", "BUY", 12, 100.2)
    b.fill(eve.id, "e2", "BUY", 13, 100.3)
    b.positions["AAPL"] = 25
    cycle(b, settings, [eve], at(12, 44, "2026-12-24"))
    assert b.closed == []
    cycle(b, settings, [eve], at(12, 46, "2026-12-24"))  # 10:46 MT, past the 10:45 MT early out-by
    assert b.closed and b.closed[0][:3] == ("AAPL", "SELL", 25)


def test_the_day_loop_ends_at_the_early_out_by(settings, tickets):
    from ibkr_bridge.runner import Day

    state = State(settings.path("state_db"))
    eve = [on_day(t, "2026-12-24", out_by="13:45") for t in tickets]
    day = Day(FakeBroker(), state, settings, "DU1", "2026-12-24", eve, True, lambda _t: None,
              Alerts(lambda _t: None, "[T]"), kill=lambda: False, load_tickets=lambda: eve)
    assert day.last_out_by() == "10:45"
    state.close()


def test_the_watchdog_acts_at_the_early_close_and_only_warns_after_it(settings, tickets):
    from ibkr_bridge.watchdog import when_to_act

    assert when_to_act("2026-12-24", at(12, 50, "2026-12-24"))[:2] == (True, True)
    assert when_to_act("2026-12-16", at(12, 50))[:2] == (False, False)  # a normal day: not yet
    assert when_to_act("2026-12-16", at(15, 50))[:2] == (True, True)
    assert when_to_act("2026-12-24", at(15, 50, "2026-12-24"))[:2] == (True, False)  # shut: warn only
    assert when_to_act("2026-12-25", at(15, 50, "2026-12-25"))[:2] == (True, False)


def test_the_watchdog_at_1250_on_a_normal_day_does_not_even_connect(settings):
    from ibkr_bridge.watchdog import run_watchdog

    state = State(settings.path("state_db"))
    connected = []
    code = run_watchdog(settings, state, SESSION, lambda b: "DU1", lambda *a: connected.append(a), lambda _t: None,
                        send=True, now=at(12, 50))
    state.close()
    assert code == 0 and connected == []


# --- 9. the open gets 2 minutes (paper may wait longer, live never), and the report counts "open unknown" ------


def test_the_report_counts_entries_cancelled_for_an_unknown_open(settings, tickets):
    from ibkr_bridge.report import report_text

    b = FakeBroker()
    cycle(b, settings, tickets[:1], at(9, 0))
    cycle(b, settings, tickets[:1], at(9, 33))  # no open by 9:32: cancelled
    cycle(b, settings, tickets[:1], at(9, 34))  # nothing left at IBKR: finished
    state = State(settings.path("state_db"))
    text = report_text(state.rows(SESSION))
    state.close()
    assert "Entries cancelled because today's open could not be read (market data?): 1" in text


def test_an_unknown_open_cancels_the_entry_after_2_minutes_by_default(settings, tickets):
    assert settings.open_grace() == 2
    b = FakeBroker()  # no opening price
    cycle(b, settings, tickets[:1], at(9, 0))
    cycle(b, settings, tickets[:1], at(9, 33))
    assert b.cancelled == [(tickets[0].id, True)]


def test_live_never_waits_more_than_2_minutes_for_the_open(tmp_path):
    s = settings_with(tmp_path, {"mode": "live", "times": {"open_unknown_cancel_minutes": 20}})
    assert s.open_grace() == 2
    (tmp_path / "p").mkdir()
    p = settings_with(tmp_path / "p", {"times": {"open_unknown_cancel_minutes": 20}})
    assert p.open_grace() == 20  # paper may wait for delayed data


def test_an_unknown_open_with_the_price_past_the_far_end_cancels_at_once(tmp_path, tickets):
    # Paper set to wait 20 minutes for delayed data: the stock gapped to $103 past the far end $100.50, so the
    # entry goes now, not after a pullback into the range at 9:40.
    s = settings_with(tmp_path, {"limits": {"allow_short": True}, "times": {"open_unknown_cancel_minutes": 20}})
    b = FakeBroker()
    cycle(b, s, tickets[:1], at(9, 0))
    b.quotes["AAPL"] = Quote(price=100.3, prior_close=100.0)  # inside the range: keep waiting for the open
    cycle(b, s, tickets[:1], at(9, 31))
    assert b.cancelled == []
    b.quotes["AAPL"] = Quote(price=103.0, prior_close=100.0)
    lines = cycle(b, s, tickets[:1], at(9, 32))
    assert b.cancelled == [(tickets[0].id, True)]
    assert any("already trades at 103.00, past the far end 100.50" in line for line in lines)


# --- 10. a late ticket already past its range is not sent ----------------------------------------------------


def test_a_late_ticket_past_the_far_end_is_skipped_for_good(settings, tickets):
    b = FakeBroker()
    b.quotes["AAPL"] = Quote(price=101.2, prior_close=100.0)  # the far end is 100.50
    lines = cycle(b, settings, tickets[:1], at(10, 30))
    assert b.placed == [] and any("past the far end 100.50" in line for line in lines)
    b.quotes["AAPL"] = Quote(price=100.3, prior_close=100.0)  # a pullback into the range later
    cycle(b, settings, tickets[:1], at(10, 45))
    assert b.placed == []


def test_before_the_open_the_last_price_does_not_skip_a_ticket(settings, tickets):
    b = FakeBroker()
    b.quotes["AAPL"] = Quote(price=101.2, prior_close=100.0)
    cycle(b, settings, tickets[:1], at(9, 0))
    assert len(b.placed) == 1  # the open check decides once the market opens


# --- 11. the dry run respects the daily caps -----------------------------------------------------------------


def test_the_dry_run_counts_would_send_against_the_caps(settings, tickets):
    settings.data["limits"]["max_new_tickets_per_day"] = 1
    b = FakeBroker()
    lines = cycle(b, settings, tickets, at(9, 0), send=False)
    assert sum("would: send" in line for line in lines) == 1
    assert any("tickets are already sent" in line for line in lines)


def test_the_tickets_command_counts_would_send_against_the_caps(tmp_path, capsys, monkeypatch):
    import ibkr_bridge.__main__ as cli

    class Fixed(datetime):
        @classmethod
        def now(cls, tz=None):
            return datetime(2026, 12, 16, 13, 0, tzinfo=tz)

    monkeypatch.setattr(cli, "datetime", Fixed)
    s = settings_with(tmp_path, {"tickets_json": str(FIXTURE),
                                 "limits": {"allow_short": True, "max_new_tickets_per_day": 1}})
    assert cli.main(["tickets", "--settings", str(s.root / "settings.json")]) == 0
    out = capsys.readouterr().out
    assert out.count("would send") == 1 and "tickets are already sent" in out
