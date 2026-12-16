"""Bridge tests. No TWS needed: a fake broker stands in for IBKR. Run: python -m pytest desk/broker/tests"""

from __future__ import annotations

import json
import sqlite3
import sys
from datetime import datetime
from pathlib import Path
from zoneinfo import ZoneInfo

import pytest

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent))

from fakes import FakeBroker  # noqa: E402
from ibkr_bridge.cycle import FillRow, run_cycle, tally  # noqa: E402
from ibkr_bridge.model import OpenOrder  # noqa: E402
from ibkr_bridge.orders import brackets_for  # noqa: E402
from ibkr_bridge.safety import Refusal, choose_account, ticket_problems  # noqa: E402
from ibkr_bridge.settings import LIVE_PHRASE, load_settings  # noqa: E402
from ibkr_bridge.state import State  # noqa: E402
from ibkr_bridge.tickets import TicketError, desk_kill_switch, load_from_json, parse_ticket  # noqa: E402

NY = ZoneInfo("America/New_York")
SESSION = "2026-12-16"
FIXTURE = HERE / "desk_tickets.json"  # made by the desk's own buildTicket (desk/src/exec/ticket.ts)


def at(hh: int, mm: int) -> datetime:
    return datetime(2026, 12, 16, hh, mm, tzinfo=NY)


class Steps:
    """A clock for the day loop: the same time until step(), then the next; it stays on the last one."""

    def __init__(self, times):
        self.times, self.i = list(times), 0

    def step(self):
        self.i = min(self.i + 1, len(self.times) - 1)

    def __call__(self):
        return self.times[self.i]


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


@pytest.fixture
def tickets():
    ts, problems = load_from_json(FIXTURE, SESSION)
    assert problems == []
    return ts


# --- tickets -------------------------------------------------------------------------------------------


def test_reads_the_desks_own_tickets(tickets):
    aapl, tsla = tickets
    assert (aapl.symbol, aapl.long, aapl.quantity, aapl.near, aapl.far) == ("AAPL", True, 25, 100.1, 100.5)
    assert (tsla.long, tsla.near, tsla.far) == (False, 100.5, 100.1)
    assert aapl.bucket == "core" and aapl.out_by == "13:45"


def test_a_stop_on_the_wrong_side_is_refused():
    body = json.loads(FIXTURE.read_text())[0]
    body["stop"] = 101.0
    with pytest.raises(TicketError):
        parse_ticket(body)


def test_reads_tickets_and_kill_switch_from_the_desk_ledger(tmp_path):
    db = tmp_path / "desk.db"
    con = sqlite3.connect(db)
    con.execute("CREATE TABLE tickets (id TEXT, body TEXT, status TEXT)")
    con.execute("CREATE TABLE state (key TEXT PRIMARY KEY, value TEXT, updated_at TEXT)")
    for t in json.loads(FIXTURE.read_text()):
        con.execute("INSERT INTO tickets VALUES (?, ?, 'working')", (t["id"], json.dumps(t)))
    con.commit()
    from ibkr_bridge.tickets import load_from_desk

    ts, _ = load_from_desk(db, SESSION)
    assert [t.symbol for t in ts] == ["AAPL", "TSLA"]
    assert load_from_desk(db, "2026-12-17")[0] == []  # another day's tickets are left alone
    assert not desk_kill_switch(db)
    con.execute("INSERT INTO state VALUES ('kill_switch', 'on', 'x')")
    con.commit()
    assert desk_kill_switch(db)


# --- orders --------------------------------------------------------------------------------------------


def test_each_half_gets_its_own_bracket_with_the_stop_at_the_broker(tickets):
    aapl, tsla = tickets
    b1, b2 = brackets_for(aapl)
    assert (b1.entry.action, b1.entry.order_type, b1.entry.stop, b1.entry.limit) == ("BUY", "STP LMT", 100.1, 100.5)
    assert (b1.entry.quantity, b1.target.limit, b1.stop.stop) == (12, 104.9, 98.2)
    assert (b2.entry.quantity, b2.target.limit) == (13, 107.3)
    s1, _ = brackets_for(tsla)
    assert (s1.entry.action, s1.entry.stop, s1.entry.limit, s1.stop.action) == ("SELL", 100.5, 100.1, "BUY")


def test_a_plan_a_bracket_cannot_play_is_skipped(tickets, settings):
    body = dict(tickets[0].raw, plan={"anchor": "open"})
    problems = ticket_problems(parse_ticket(body), settings, session=SESSION, tickets_sent_today=0, notional_sent_today=0)
    assert any("anchor" in p for p in problems)


# --- safety --------------------------------------------------------------------------------------------


def test_paper_mode_trades_only_a_paper_account(settings):
    assert choose_account(settings, ["DU1234567"]) == "DU1234567"
    with pytest.raises(Refusal, match="not a paper account"):
        choose_account(settings, ["U7654321"])
    with pytest.raises(Refusal, match="set \"account\""):
        choose_account(settings, ["DU1", "DU2"])


def test_live_needs_every_switch(tmp_path, monkeypatch):
    p = tmp_path / "s.json"
    p.write_text(json.dumps({"mode": "live", "live": {"enabled": True, "account": "U7654321"}}))
    s = load_settings(p)
    monkeypatch.delenv("IBKR_LIVE_CONFIRM", raising=False)
    with pytest.raises(Refusal, match="IBKR_LIVE_CONFIRM"):
        choose_account(s, ["U7654321"])
    monkeypatch.setenv("IBKR_LIVE_CONFIRM", LIVE_PHRASE)
    assert choose_account(s, ["U7654321"]) == "U7654321"
    with pytest.raises(Refusal):
        choose_account(s, ["DU1234567"])  # a paper account in live mode
    assert s.limit("max_new_tickets_per_day") == 1  # live caps are tighter


def test_caps_and_shorts(tickets, settings, tmp_path):
    aapl, tsla = tickets
    ok = dict(session=SESSION, tickets_sent_today=0, notional_sent_today=0)
    assert ticket_problems(aapl, settings, **ok) == []
    assert any("day cap" in p for p in ticket_problems(aapl, settings, session=SESSION, tickets_sent_today=0, notional_sent_today=24000))
    assert any("already sent" in p for p in ticket_problems(aapl, settings, session=SESSION, tickets_sent_today=3, notional_sent_today=0))
    assert any("not today" in p for p in ticket_problems(aapl, settings, session="2026-12-17", tickets_sent_today=0, notional_sent_today=0))
    p = tmp_path / "cash.json"
    p.write_text(json.dumps({"desk_config": settings["desk_config"]}))
    cash = load_settings(p)
    assert any("cannot short" in x for x in ticket_problems(tsla, cash, **ok))


# --- the cycle -----------------------------------------------------------------------------------------


def cycle(broker, settings, tickets, when, send=True, kill=False):
    state = State(settings.path("state_db"))
    try:
        return run_cycle(broker, state, settings, tickets, "DU1", when, send=send, kill=kill)
    finally:
        state.close()


def test_dry_run_sends_nothing(settings, tickets):
    b = FakeBroker()
    lines = cycle(b, settings, tickets, at(9, 0), send=False)
    assert b.placed == [] and any("would" in line for line in lines)


def test_sends_once_and_never_twice(settings, tickets):
    b = FakeBroker()
    cycle(b, settings, tickets, at(9, 0))
    cycle(b, settings, tickets, at(9, 5))
    assert [p[0] for p in b.placed] == [t.id for t in tickets]


def test_nothing_new_before_the_window_or_with_the_kill_switch(settings, tickets):
    b = FakeBroker()
    cycle(b, settings, tickets, at(7, 0))
    cycle(b, settings, tickets, at(9, 0), kill=True)
    assert b.placed == []


def test_an_open_past_the_range_expires_the_entry(settings, tickets):
    b = FakeBroker()
    cycle(b, settings, tickets, at(9, 0))
    b.opens["AAPL"] = 101.2  # above the far end 100.5
    lines = cycle(b, settings, tickets, at(9, 35))
    assert (tickets[0].id, True) in b.cancelled
    assert any("opened at 101.20" in line for line in lines)


def test_out_by_closes_only_the_tickets_own_shares(settings, tickets):
    b = FakeBroker()
    aapl = tickets[0]
    cycle(b, settings, tickets[:1], at(9, 0))
    b.fill_rows[aapl.id] = [FillRow(aapl.id + "|e1", "BUY", 12, 100.2), FillRow(aapl.id + "|e2", "BUY", 13, 100.3)]
    b.positions["AAPL"] = 125  # 100 more were already in the account: they must not be sold
    cycle(b, settings, tickets[:1], at(10, 0))
    assert b.closed == []
    cycle(b, settings, tickets[:1], at(15, 46))  # 13:46 MT, past the 13:45 out-by
    assert b.closed == [("AAPL", "SELL", 25)]
    b.fill_rows[aapl.id].append(FillRow(aapl.id + "|flat", "SELL", 25, 101.0))
    lines = cycle(b, settings, tickets[:1], at(15, 47))
    assert any("closed" in line and "P&L $18.70" in line for line in lines)


def test_tally_for_a_short():
    t = tally([FillRow("x|e1", "SELL", 10, 100.0), FillRow("x|s1", "BUY", 10, 102.0, commission=1.0)], long=False)
    assert (t.net, t.pnl) == (0, -21.0)


def test_report_separates_plumbing_from_results(settings, tickets):
    from ibkr_bridge.report import report_text

    state = State(settings.path("state_db"))
    aapl = tickets[0]
    state.record_sent(aapl, "DU1", "paper", json.dumps(aapl.raw))
    state.update(aapl.id, status="done", entry_avg=100.15, exit_avg=101.0, pnl=21.25)
    text = report_text(state.rows())
    assert "Tickets not finished cleanly: 0" in text
    assert "Win rate: 1/1" in text and "+5.0 cents" in text
    assert "not the strategy" in text
    state.close()


def test_live_unlocks_only_after_clean_paper_sessions():
    from ibkr_bridge.safety import paper_record_problems

    def row(session, status="done", mode="paper"):
        return {"session": session, "status": status, "mode": mode}

    nine = [row(f"2026-12-{d:02d}") for d in range(1, 10)]
    assert any("9 paper session" in p for p in paper_record_problems(nine, 10))
    ten = nine + [row("2026-12-10")]
    assert paper_record_problems(ten, 10) == []
    assert any("never finished" in p for p in paper_record_problems(ten + [row("2026-12-11", "flat")], 10))


def test_pull_decrypts_the_desks_backup_and_refuses_a_stale_one(tmp_path, monkeypatch):
    """Builds a backup exactly as .github/workflows/desk.yml does (tar desk/data | openssl enc), then pulls it."""
    import io
    import subprocess
    import zipfile

    from ibkr_bridge import pull as P

    src = tmp_path / "repo"
    (src / "desk" / "data").mkdir(parents=True)
    db = src / "desk" / "data" / "desk.db"
    con = sqlite3.connect(db)
    con.execute("CREATE TABLE runs (id TEXT, kind TEXT, started_at TEXT, finished_at TEXT, note TEXT)")
    con.execute("INSERT INTO runs VALUES ('r1', 'scan', '2026-12-16T12:09:00.000Z', '2026-12-16T12:11:00.000Z', '')")
    con.commit()
    con.close()
    original = db.read_bytes()
    enc = subprocess.run(
        "tar -cz desk/data | openssl enc -aes-256-cbc -pbkdf2 -iter 200000 -salt -pass env:PASSPHRASE",
        shell=True, cwd=src, capture_output=True, env={"PASSPHRASE": "long phrase", "PATH": "/usr/bin:/bin"}, check=True,
    ).stdout
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as z:
        z.writestr("ledger.tar.gz.enc", enc)
    listing = {"artifacts": [{"created_at": "2026-12-16T13:20:00Z", "expired": False, "archive_download_url": "zip-url"}]}
    monkeypatch.setattr(P, "_get", lambda url, token, accept=None: buf.getvalue() if url == "zip-url" else json.dumps(listing).encode())
    env = {"GITHUB_REPOSITORY": "o/r", "GITHUB_TOKEN": "t", "LEDGER_BACKUP_PASSPHRASE": "long phrase"}
    dest = tmp_path / "out" / "desk.db"
    assert "ledger from" in P.pull(dest, env, "2026-12-16")
    assert dest.read_bytes() == original
    with pytest.raises(P.PullError, match="not today"):
        P.pull(dest, env, "2026-12-17")
    # A backup made on the right day but before the scan (a 1 AM manual run) is refused too.
    listing["artifacts"][0]["created_at"] = "2026-12-17T06:29:00Z"
    with pytest.raises(P.PullError, match="before today's morning scan"):
        P.pull(dest, env, "2026-12-17")
    listing["artifacts"][0]["created_at"] = "2026-12-16T13:20:00Z"
    with pytest.raises(P.PullError, match="does not match"):
        P.pull(dest, {**env, "LEDGER_BACKUP_PASSPHRASE": "wrong"}, "2026-12-16")


def test_phone_commands_only_from_your_chat(monkeypatch):
    from ibkr_bridge.commands import TelegramCommands

    tc = TelegramCommands("tok", "42")
    updates = {"result": [
        {"update_id": 1, "message": {"chat": {"id": 42}, "text": "/stop"}},
        {"update_id": 2, "message": {"chat": {"id": 99}, "text": "/flatten"}},
        {"update_id": 3, "message": {"chat": {"id": 42}, "text": "/status@my_bridge_bot"}},
        {"update_id": 4, "message": {"chat": {"id": 42}, "text": "hello"}},
    ]}
    monkeypatch.setattr(tc, "_call", lambda method, params: updates)
    assert tc.poll() == ["/stop", "/status"]
    assert tc.offset == 5


# --- errors never end the day (B2) ---------------------------------------------------------------------


def test_an_unknown_stock_is_skipped_and_alerted_and_the_rest_still_go(settings, tickets):
    b = FakeBroker()
    b.unknown.add("AAPL")
    sent = []
    state = State(settings.path("state_db"))
    lines = run_cycle(b, state, settings, tickets, "DU1", at(9, 0), send=True, kill=False, notify=sent.append)
    assert [p[0] for p in b.placed] == [tickets[1].id]
    assert any("IBKR does not know the stock AAPL" in line for line in lines)
    assert sum("AAPL" in m for m in sent) == 1
    # Not tried again on the next pass, and it does not use up the day's ticket count.
    run_cycle(b, state, settings, tickets, "DU1", at(9, 5), send=True, kill=False, notify=sent.append)
    assert sum("AAPL" in m for m in sent) == 1
    assert state.day_totals(SESSION)[0] == 1
    state.close()


def test_an_error_on_one_ticket_does_not_stop_the_others(settings, tickets):
    from ibkr_bridge.cycle import Alerts

    b = FakeBroker()
    aapl, tsla = tickets
    cycle(b, settings, tickets, at(9, 0))
    b.fail["fills:" + aapl.id] = ConnectionError("socket dropped")
    b.fill_rows[tsla.id] = [FillRow(tsla.id + "|e1", "SELL", 5, 100.3)]
    sent = []
    alert = Alerts(sent.append, "[PAPER IBKR]")
    state = State(settings.path("state_db"))
    for minute in (5, 6):
        lines = run_cycle(b, state, settings, tickets, "DU1", at(10, minute), send=True, kill=False,
                          notify=sent.append, alert=alert)
    assert any("ERROR watching AAPL" in line for line in lines)
    assert state.rows(SESSION)[1]["status"] == "working"  # TSLA was still handled
    assert sum("socket dropped" in m for m in sent) == 1  # one alert per kind of error, not every pass
    state.close()


def test_the_day_loop_outlives_a_failing_pass(settings, tickets):
    from ibkr_bridge.cycle import Alerts
    from ibkr_bridge.runner import EXIT_OK, Day

    b = FakeBroker()
    b.fail["ensure_connected"] = RuntimeError("gateway restarting")
    state = State(settings.path("state_db"))
    clock = Steps([at(9, 0), at(9, 0), at(15, 50)])
    sent = []
    day = Day(b, state, settings, "DU1", SESSION, list(tickets), True, sent.append, Alerts(sent.append, "[P]"),
              kill=lambda: False, load_tickets=lambda: list(tickets), clock=clock)
    naps = []

    def sleep(seconds):
        naps.append(seconds)
        assert len(naps) < 10, "the loop did not end"
        b.fail.clear()  # the gateway is back for the next pass
        clock.step()

    assert day.run(sleep) == EXIT_OK
    assert len(naps) >= 2  # it went round again after the failed pass
    assert sum("gateway restarting" in m for m in sent) == 1
    state.close()


# --- never send twice (B4) -----------------------------------------------------------------------------


def test_a_row_is_written_before_the_first_order_goes_out(settings, tickets):
    b = FakeBroker()
    seen = []
    real_place = b.place

    def place(t, brackets, account):
        state = State(settings.path("state_db"))
        seen.append(state.rows(SESSION)[-1]["status"])
        state.close()
        return real_place(t, brackets, account)

    b.place = place
    cycle(b, settings, tickets[:1], at(9, 0))
    assert seen == ["sending"]


def test_a_crash_mid_send_is_never_sent_again(settings, tickets):
    b = FakeBroker()
    aapl = tickets[0]
    b.fail["place"] = ConnectionError("socket dropped mid-send")
    cycle(b, settings, tickets[:1], at(9, 0))
    b.fail.clear()
    # The first bracket did reach IBKR before the drop.
    b.orders.append(OpenOrder(aapl.id + "|e1", "AAPL", "BUY", 12, "PreSubmitted", "STP LMT", 100.5))
    lines = cycle(b, settings, tickets[:1], at(9, 1))
    assert b.placed == []
    assert any("reached IBKR" in line for line in lines)
    state = State(settings.path("state_db"))
    assert state.rows(SESSION)[0]["status"] == "sent"
    state.close()


def test_a_crash_mid_send_with_nothing_at_ibkr_is_closed_out(settings, tickets):
    b = FakeBroker()
    b.fail["place"] = ConnectionError("socket dropped before the first order")
    cycle(b, settings, tickets[:1], at(9, 0))
    b.fail.clear()
    cycle(b, settings, tickets[:1], at(9, 1))
    assert b.placed == []
    state = State(settings.path("state_db"))
    assert state.rows(SESSION)[0]["status"] == "rejected"
    state.close()


def test_a_lost_ledger_does_not_resend_what_ibkr_already_has(settings, tickets):
    b = FakeBroker()
    cycle(b, settings, tickets, at(9, 0))
    assert len(b.placed) == 2
    settings.path("state_db").unlink()  # broker.db lost
    lines = cycle(b, settings, tickets, at(9, 5))
    assert len(b.placed) == 2
    assert sum("already at IBKR" in line for line in lines) == 2


def test_day_caps_count_what_ibkr_shows(settings, tickets):
    b = FakeBroker()
    for i in range(3):  # three other tickets were sent and filled today, but the ledger does not have them
        b.fill(f"ticket:x{i}", "e1", "BUY", 10, 50.0)
    lines = cycle(b, settings, tickets[:1], at(9, 0))
    assert b.placed == []
    assert any("tickets are already sent" in line for line in lines)


def test_startup_mismatch_holds_new_tickets(settings, tickets):
    from ibkr_bridge.reconcile import reconcile

    b = FakeBroker()
    b.orders.append(OpenOrder("ticket:old-unknown|s1", "MSFT", "SELL", 10, "Submitted", "STP"))
    state = State(settings.path("state_db"))
    found = reconcile(b, state, settings, "DU1", SESSION, tickets, send=True)
    assert len(found.mismatches) == 1 and "does not know" in found.mismatches[0]
    lines = run_cycle(b, state, settings, tickets, "DU1", at(9, 0), send=True, kill=False, hold="mismatch")
    assert b.placed == [] and any("on hold" in line for line in lines)
    state.close()


def test_startup_flags_a_position_smaller_than_the_tickets_fills(settings, tickets):
    from ibkr_bridge.reconcile import reconcile

    b = FakeBroker()
    aapl = tickets[0]
    cycle(b, settings, tickets[:1], at(9, 0))
    b.fill(aapl.id, "e1", "BUY", 12, 100.2)
    b.positions["AAPL"] = 0  # someone sold them outside the bridge
    state = State(settings.path("state_db"))
    found = reconcile(b, state, settings, "DU1", SESSION, tickets[:1], send=True)
    assert any("AAPL" in m for m in found.mismatches)
    b.positions["AAPL"] = 112  # the ticket's 12 plus 100 of your own: fine
    assert reconcile(b, state, settings, "DU1", SESSION, tickets[:1], send=True).mismatches == []
    state.close()


def test_startup_adopts_todays_ticket_found_at_ibkr(settings, tickets):
    from ibkr_bridge.reconcile import reconcile

    b = FakeBroker()
    aapl = tickets[0]
    b.orders.append(OpenOrder(aapl.id + "|e1", "AAPL", "BUY", 12, "PreSubmitted", "STP LMT", 100.5))
    state = State(settings.path("state_db"))
    found = reconcile(b, state, settings, "DU1", SESSION, tickets, send=True)
    assert found.mismatches == [] and state.was_sent(aapl.id)
    state.close()


def test_only_one_bridge_at_a_time(tmp_path):
    from ibkr_bridge.lock import AlreadyRunning, single_bridge

    first = single_bridge(tmp_path / "broker.lock")
    with pytest.raises(AlreadyRunning):
        single_bridge(tmp_path / "broker.lock")
    first.close()
    single_bridge(tmp_path / "broker.lock").close()
