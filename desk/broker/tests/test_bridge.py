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
    con.execute("INSERT INTO state VALUES ('halted', 'on', 'x')")  # the desk's drawdown halt (D9)
    con.commit()
    assert desk_kill_switch(db)
    con.execute("UPDATE state SET value = 'off' WHERE key = 'halted'")
    con.execute("INSERT INTO state VALUES ('kill_switch', 'on', 'x')")
    con.commit()
    assert desk_kill_switch(db)


def test_the_best_scored_idea_comes_first(tmp_path):
    db = tmp_path / "desk.db"
    con = sqlite3.connect(db)
    con.execute("CREATE TABLE tickets (id TEXT, body TEXT, status TEXT)")
    con.execute("CREATE TABLE proposals (id TEXT PRIMARY KEY, score REAL NOT NULL)")
    body = json.loads(FIXTURE.read_text())
    for t in body:
        con.execute("INSERT INTO tickets VALUES (?, ?, 'working')", (t["id"], json.dumps(t)))
    aapl, tsla = body
    con.execute("INSERT INTO proposals VALUES (?, 0.4)", (aapl["proposalId"],))
    con.execute("INSERT INTO proposals VALUES (?, 0.9)", (tsla["proposalId"],))
    con.commit()
    from ibkr_bridge.tickets import load_from_desk

    assert [t.symbol for t in load_from_desk(db, SESSION)[0]] == ["TSLA", "AAPL"]
    con.execute("DELETE FROM proposals WHERE score = 0.9")  # no score: last
    con.commit()
    con.close()
    assert [t.symbol for t in load_from_desk(db, SESSION)[0]] == ["AAPL", "TSLA"]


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
    assert any("shorts stay off" in x for x in ticket_problems(tsla, cash, **ok))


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


def test_live_unlocks_only_after_clean_paper_sessions(settings):
    from ibkr_bridge.safety import paper_record_problems

    live = settings["live"]

    def row(session, status="done", mode="paper", exits="target"):
        return {"session": session, "status": status, "mode": mode, "exits": exits}

    nine = [row(f"2026-12-{d:02d}") for d in range(1, 10)]
    assert any("9 paper session" in p for p in paper_record_problems(nine, live))
    ten = nine + [row("2026-12-10", exits="close")]
    assert paper_record_problems(ten, live) == []
    assert any("never finished" in p for p in paper_record_problems(ten + [row("2026-12-11", "flat")], live))


def test_live_needs_real_fills_and_exits_and_no_mismatches(settings):
    from ibkr_bridge.safety import paper_record_problems

    live = settings["live"]

    def row(d, status="done", exits="target"):
        return {"session": f"2026-12-{d:02d}", "status": status, "mode": "paper", "exits": exits}

    unfilled = [row(d, "expired", None) for d in range(1, 11)]  # ten days, nothing ever filled
    assert any("0 paper trade(s) filled" in p for p in paper_record_problems(unfilled, live))
    no_close = [row(d) for d in range(1, 11)]
    assert any("out-by close" in p for p in paper_record_problems(no_close, live))
    no_stop = [row(d, exits="close") for d in range(1, 11)]
    assert any("stop or target" in p for p in paper_record_problems(no_stop, live))
    good = no_close[:9] + [row(10, exits="close")]
    assert paper_record_problems(good, live) == []
    found = paper_record_problems(good, live, ["2026-12-05T15:00:00+00:00"])
    assert any("mismatch" in p for p in found)
    later = good + [row(d) for d in range(11, 16)]  # five more clean days: the old mismatch is out of the window
    assert paper_record_problems(later, live, ["2026-12-05T15:00:00+00:00"]) == []


def test_a_finished_trade_records_how_it_got_out(settings, tickets):
    b = FakeBroker()
    aapl = tickets[0]
    cycle(b, settings, tickets[:1], at(9, 0))
    b.opens["AAPL"] = 100.0
    b.fill(aapl.id, "e1", "BUY", 12, 100.2)
    b.fill(aapl.id, "e2", "BUY", 13, 100.3)
    b.fill(aapl.id, "t1", "SELL", 12, 101.0)
    b.fill(aapl.id, "s2", "SELL", 13, 99.0)
    b.orders.clear()  # each bracket's other leg was cancelled by IBKR
    cycle(b, settings, tickets[:1], at(10, 0))
    assert rows(settings)["AAPL"]["status"] == "done"
    assert rows(settings)["AAPL"]["exits"] == "stop,target"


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
    con.execute("INSERT INTO runs VALUES ('r1', 'scan', '2026-12-16T13:09:00.000Z', '2026-12-16T13:11:00.000Z', '')")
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
    main = {"head_branch": "main"}
    listing = {"artifacts": [{"created_at": "2026-12-16T13:20:00Z", "expired": False, "archive_download_url": "zip-url",
                              "workflow_run": main}]}
    monkeypatch.setattr(P, "_get", lambda url, token, accept=None: buf.getvalue() if url == "zip-url" else json.dumps(listing).encode())
    env = {"GITHUB_REPOSITORY": "o/r", "GITHUB_TOKEN": "t", "LEDGER_BACKUP_PASSPHRASE": "long phrase"}
    dest = tmp_path / "out" / "desk.db"
    assert "ledger from" in P.pull(dest, env, "2026-12-16")
    assert dest.read_bytes() == original
    with pytest.raises(P.PullError, match="not today"):
        P.pull(dest, env, "2026-12-17")
    # A backup made on the right day but before the scan (a 1 AM manual run) is refused too.
    listing["artifacts"][0]["created_at"] = "2026-12-17T06:29:00Z"
    with pytest.raises(P.PullError, match="no morning scan from today"):
        P.pull(dest, env, "2026-12-17")
    listing["artifacts"][0]["created_at"] = "2026-12-16T13:20:00Z"
    assert P.pull(dest, env, "2026-12-16").startswith("unchanged")  # the same artifact is not fetched again
    P.marker(dest).unlink()
    with pytest.raises(P.PullError, match="does not match"):
        P.pull(dest, {**env, "LEDGER_BACKUP_PASSPHRASE": "wrong"}, "2026-12-16")
    # An artifact from any other branch is never used, however new.
    listing["artifacts"].insert(0, {**listing["artifacts"][0], "created_at": "2026-12-16T14:00:00Z",
                                    "workflow_run": {"head_branch": "claude/some-branch"}})
    assert P.backups("o/r", "t")[0]["created_at"] == "2026-12-16T13:20:00Z"
    listing["artifacts"] = listing["artifacts"][:1]
    with pytest.raises(P.PullError, match="main branch"):
        P.backups("o/r", "t")


def ledger_with_scan(path, started_utc):
    con = sqlite3.connect(path)
    con.execute("CREATE TABLE runs (id TEXT, kind TEXT, started_at TEXT, finished_at TEXT, note TEXT)")
    con.execute("INSERT INTO runs VALUES ('r1', 'scan', ?, ?, '')", (started_utc, started_utc))
    con.commit()
    con.close()
    return path


def test_only_a_morning_scan_counts(tmp_path):
    from ibkr_bridge.pull import scanned_today

    night = ledger_with_scan(tmp_path / "night.db", "2026-12-16T05:51:00.000Z")  # 00:51 ET, a stray cron
    morning = ledger_with_scan(tmp_path / "morning.db", "2026-12-16T13:09:00.000Z")  # 08:09 ET
    assert not scanned_today(night, "2026-12-16")
    assert scanned_today(morning, "2026-12-16")
    assert not scanned_today(morning, "2026-12-17")


def test_a_failed_pull_after_a_restart_keeps_todays_morning_ledger(settings, monkeypatch):
    from ibkr_bridge import __main__ as M
    from ibkr_bridge import pull as P

    def broken(*a, **k):
        raise P.PullError("GitHub is down")

    monkeypatch.setattr(P, "pull", broken)
    settings.data["telegram"] = False
    assert M._pull(settings, {}, "2026-12-16", None) == M.EXIT_NO_LEDGER
    ledger_with_scan(settings.path("desk_db"), "2026-12-16T13:09:00.000Z")
    assert M._pull(settings, {}, "2026-12-16", None) == 0


def test_the_ledger_is_pulled_again_only_before_place_from_ny(settings, tickets):
    from ibkr_bridge.cycle import Alerts
    from ibkr_bridge.runner import EXIT_OK, Day

    b = FakeBroker()
    state = State(settings.path("state_db"))
    clock = Steps([at(7, 50), at(7, 59), at(8, 0), at(15, 50)])
    pulls = []
    day = Day(b, state, settings, "DU1", SESSION, [], True, print, Alerts(print, "[P]"), kill=lambda: False,
              load_tickets=lambda: [], clock=clock, repull=lambda: pulls.append(clock()))

    def sleep(_):
        clock.step()

    assert day.run(sleep) == EXIT_OK
    state.close()
    assert pulls == [at(7, 50), at(7, 59)]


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


# --- the cutoff, the out-by close, and earlier days (B3, B6, B13) --------------------------------------


def rows(settings):
    state = State(settings.path("state_db"))
    try:
        return {r["symbol"]: dict(r) for r in state.rows()}
    finally:
        state.close()


def test_bracket_two_entry_is_cancelled_at_the_cutoff_after_bracket_one_finished(settings, tickets):
    b = FakeBroker()
    aapl = tickets[0]
    cycle(b, settings, tickets[:1], at(9, 0))
    b.fill(aapl.id, "e1", "BUY", 12, 100.2)
    b.fill(aapl.id, "t1", "SELL", 12, 104.9)  # bracket 1 in and out; bracket 2's entry still waits
    b.orders = [o for o in b.orders if o.ref not in (aapl.id + "|s1",)]  # the target filled, OCA cancels the stop
    cycle(b, settings, tickets[:1], at(11, 0))
    assert rows(settings)["AAPL"]["status"] == "working"  # not done while an entry is live at IBKR
    cycle(b, settings, tickets[:1], at(15, 31))  # 13:31 MT, past the 13:30 cutoff
    assert (aapl.id, True) in b.cancelled
    assert not [o for o in b.orders if o.leg == "e2"]
    cycle(b, settings, tickets[:1], at(15, 32))
    assert rows(settings)["AAPL"]["status"] == "done"


def test_a_late_fill_on_a_done_ticket_is_reopened_and_closed(settings, tickets):
    b = FakeBroker()
    aapl = tickets[0]
    cycle(b, settings, tickets[:1], at(9, 0))
    b.fill(aapl.id, "e1", "BUY", 12, 100.2)
    b.fill(aapl.id, "t1", "SELL", 12, 104.9)
    b.orders = []  # bracket 2's entry was cancelled at the cutoff
    cycle(b, settings, tickets[:1], at(15, 32))
    assert rows(settings)["AAPL"]["status"] == "done"
    b.fill(aapl.id, "e2", "BUY", 13, 100.4)  # the cancel lost the race: bracket 2 filled after all
    b.positions["AAPL"] = 13
    lines = cycle(b, settings, tickets[:1], at(15, 40))
    assert any("after the ticket was finished" in x for x in lines)
    # Its stop went with the cancel, so the shares are unprotected: closed at once, not at the out-by time.
    assert b.closed == [("AAPL", "SELL", 13)] and rows(settings)["AAPL"]["status"] == "flat"


def test_out_by_waits_for_ibkr_to_confirm_the_cancels(settings, tickets):
    from ibkr_bridge.model import CancelNotConfirmed

    b = FakeBroker()
    aapl = tickets[0]
    cycle(b, settings, tickets[:1], at(9, 0))
    b.fill(aapl.id, "e1", "BUY", 12, 100.2)
    b.positions["AAPL"] = 12
    b.fail["cancel"] = CancelNotConfirmed("IBKR has not confirmed the cancel of s1")
    lines = cycle(b, settings, tickets[:1], at(15, 46))
    assert b.closed == [] and any("not confirmed" in x for x in lines)
    b.fail.clear()
    cycle(b, settings, tickets[:1], at(15, 47))
    assert b.closed == [("AAPL", "SELL", 12)]


def test_out_by_closes_what_is_left_after_a_fill_during_the_cancel(settings, tickets):
    b = FakeBroker()
    aapl = tickets[0]
    cycle(b, settings, tickets[:1], at(9, 0))
    b.fill(aapl.id, "e1", "BUY", 12, 100.2)
    b.fill(aapl.id, "e2", "BUY", 13, 100.3)
    b.positions["AAPL"] = 25

    def target_fills_while_cancelling(_tid):
        if not b.fill_rows[aapl.id][2:]:
            b.fill(aapl.id, "t1", "SELL", 12, 104.9)
            b.positions["AAPL"] = 13

    b.on_cancel = target_fills_while_cancelling
    cycle(b, settings, tickets[:1], at(15, 46))
    assert b.closed == [("AAPL", "SELL", 13)]  # not 25: that would have left the account short 12


def test_a_close_that_did_not_fill_is_sent_again(settings, tickets):
    b = FakeBroker()
    aapl = tickets[0]
    cycle(b, settings, tickets[:1], at(9, 0))
    b.fill(aapl.id, "e1", "BUY", 12, 100.2)
    b.positions["AAPL"] = 12
    cycle(b, settings, tickets[:1], at(15, 46))
    assert rows(settings)["AAPL"]["status"] == "flat"
    lines = cycle(b, settings, tickets[:1], at(15, 47))  # the close did not fill
    assert b.closed == [("AAPL", "SELL", 12)] * 2 and any("try 2" in x for x in lines)
    b.fill(aapl.id, "flat", "SELL", 12, 101.0)
    b.positions["AAPL"] = 0
    cycle(b, settings, tickets[:1], at(15, 48))
    assert rows(settings)["AAPL"]["status"] == "done"


def earlier_row(settings, ticket, own, status="working"):
    state = State(settings.path("state_db"))
    state.record_sent(ticket, "DU1", "paper", json.dumps(ticket.raw))
    state.db.execute("UPDATE sent SET session = '2026-12-15', status = ?, own_shares = ? WHERE ticket_id = ?",
                     (status, own, ticket.id))
    state.db.commit()
    state.close()


def test_a_trade_held_from_an_earlier_day_is_closed_and_then_finished(settings, tickets):
    b = FakeBroker()
    aapl = tickets[0]
    earlier_row(settings, aapl, 25)
    b.positions["AAPL"] = 25
    b.orders.append(OpenOrder(aapl.id + "|s1", "AAPL", "SELL", 12, "PreSubmitted", "STP"))  # a GTC stop
    lines = cycle(b, settings, [], at(9, 35))
    assert b.closed == [("AAPL", "SELL", 25)] and any("held from 2026-12-15" in x for x in lines)
    assert (aapl.id, False) in b.cancelled
    b.fill(aapl.id, "flat", "SELL", 25, 99.0)
    b.positions["AAPL"] = 0
    cycle(b, settings, [], at(9, 36))
    assert rows(settings)["AAPL"]["status"] == "done"


def test_an_earlier_ticket_found_flat_is_finished_and_a_disagreement_is_a_mismatch(settings, tickets):
    from ibkr_bridge.reconcile import reconcile

    aapl, tsla = tickets
    b = FakeBroker()
    earlier_row(settings, aapl, 25)  # the stop filled after the bridge stopped watching
    b.orders.append(OpenOrder(aapl.id + "|t2", "AAPL", "SELL", 13, "Submitted", "LMT"))  # a GTC target left over
    earlier_row(settings, tsla, -10)
    b.positions["TSLA"] = -4  # the account holds less than the ticket should
    state = State(settings.path("state_db"))
    found = reconcile(b, state, settings, "DU1", SESSION, [], send=True)
    assert [m for m in found.mismatches if "TSLA" in m] and not [m for m in found.mismatches if "AAPL" in m]
    state.close()
    cycle(b, settings, [], at(9, 35))
    r = rows(settings)
    assert r["AAPL"]["status"] == "done" and "not watching" in r["AAPL"]["note"]
    assert (aapl.id, False) in b.cancelled  # a stray GTC exit with nothing to protect is cancelled
    assert r["TSLA"]["status"] == "working" and b.closed == []


def test_flatten_all_sessions_closes_earlier_tickets_too(settings, tickets):
    from ibkr_bridge.flatten import flatten_session

    aapl = tickets[0]
    b = FakeBroker()
    earlier_row(settings, aapl, 25)
    b.positions["AAPL"] = 25
    state = State(settings.path("state_db"))
    assert flatten_session(b, state, settings, "DU1", SESSION, send=True, notify=print, why="by hand").tickets == 0
    assert flatten_session(b, state, settings, "DU1", SESSION, send=True, notify=print, why="by hand",
                           all_sessions=True).tickets == 1
    assert b.closed == [("AAPL", "SELL", 25)]
    state.close()


# --- keep the bridge's shares apart from yours (B5) ----------------------------------------------------


def test_no_ticket_in_a_stock_the_account_already_holds_or_trades(settings, tickets):
    b = FakeBroker()
    aapl, tsla = tickets
    b.positions["AAPL"] = 100  # your own shares
    b.orders.append(OpenOrder("ticket:other|s1", "TSLA", "BUY", 5, "Submitted", "STP"))  # another ticket's stop
    lines = cycle(b, settings, tickets, at(9, 0))
    assert b.placed == []
    assert any("already holds +100 AAPL" in x for x in lines)
    assert any("already has orders working in TSLA" in x for x in lines)


def test_out_by_refuses_and_alerts_when_the_account_holds_less(settings, tickets):
    b = FakeBroker()
    aapl, tsla = tickets
    cycle(b, settings, tickets[1:], at(9, 0))
    b.fill(tsla.id, "e1", "SELL", 5, 100.3)  # short 5 for the ticket
    b.positions["TSLA"] = 100  # ...but the account is long 100: the short sold your own shares
    sent = []
    state = State(settings.path("state_db"))
    lines = run_cycle(b, state, settings, tickets[1:], "DU1", at(15, 46), send=True, kill=False, notify=sent.append)
    assert b.closed == [] and any("NOT closed" in x for x in lines)
    assert any("NOT closed" in m for m in sent)
    assert state.rows(SESSION)[0]["status"] != "done"
    assert state.db.execute("SELECT COUNT(*) FROM events WHERE kind = 'mismatch'").fetchone()[0] == 1
    state.close()


# --- rejected orders and unprotected positions (B7) ----------------------------------------------------


def test_a_rejected_leg_cancels_the_ticket_and_says_why(settings, tickets):
    b = FakeBroker()
    aapl = tickets[0]
    b.reject["s2"] = "Order rejected - reason: stop price is too close (code 201)"
    sent = []
    state = State(settings.path("state_db"))
    run_cycle(b, state, settings, tickets[:1], "DU1", at(9, 0), send=True, kill=False, notify=sent.append)
    row = state.rows(SESSION)[0]
    assert row["status"] == "rejected" and "too close" in row["note"]
    assert (aapl.id, False) in b.cancelled and not [o for o in b.orders if o.ticket_id == aapl.id]
    assert any("REJECTED" in m and "too close" in m for m in sent)
    state.close()


def test_a_filled_entry_without_a_live_stop_is_closed_at_once(settings, tickets):
    b = FakeBroker()
    aapl = tickets[0]
    cycle(b, settings, tickets[:1], at(9, 0))
    b.fill(aapl.id, "e1", "BUY", 12, 100.2)
    b.positions["AAPL"] = 12
    b.orders = [o for o in b.orders if o.leg != "s1"]  # the stop leg is gone (rejected after the fill)
    sent = []
    state = State(settings.path("state_db"))
    run_cycle(b, state, settings, tickets[:1], "DU1", at(10, 0), send=True, kill=False, notify=sent.append)
    assert b.closed == [("AAPL", "SELL", 12)]
    assert any("stop for bracket 1 is not live" in m for m in sent)
    state.close()


def test_a_stop_still_waiting_for_ibkr_is_given_a_pass(settings, tickets):
    b = FakeBroker()
    aapl = tickets[0]
    cycle(b, settings, tickets[:1], at(9, 0))
    b.fill(aapl.id, "e1", "BUY", 12, 100.2)
    b.orders = [OpenOrder(o.ref, o.symbol, o.action, o.quantity, "PendingSubmit" if o.leg == "s1" else o.status,
                          o.order_type, o.limit) for o in b.orders]
    cycle(b, settings, tickets[:1], at(10, 0))
    assert b.closed == []


def test_ibkr_error_codes_are_logged(settings, tickets):
    b = FakeBroker()
    b.errors = ["IBKR 201 (request 7 AAPL): Order rejected", "IBKR 2104 (request -1): Market data farm is OK"]
    state = State(settings.path("state_db"))
    lines = run_cycle(b, state, settings, [], "DU1", at(9, 0), send=True, kill=False)
    logged = [r[0] for r in state.db.execute("SELECT text FROM events WHERE kind = 'ibkr'")]
    assert len(logged) == 2 and any("201" in x for x in lines) and not any("2104" in x for x in lines)
    state.close()


# --- the out-by watchdog and client ids (B9, B16) ------------------------------------------------------


def watchdog_world(settings, tickets):
    """IBKR after a day where the bridge died at 14:00: AAPL still holds 25 shares under the bridge's refs."""
    b = FakeBroker()
    cycle(b, settings, tickets[:1], at(9, 0))
    aapl = tickets[0]
    b.fill_rows[aapl.id] = [FillRow(aapl.id + "|e1", "BUY", 25, 100.2, symbol="AAPL")]
    b.positions["AAPL"] = 25
    return b


def run_the_watchdog(settings, b, *, send=True):
    from ibkr_bridge.watchdog import run_watchdog

    ids, sent = [], []
    state = State(settings.path("state_db"))

    def connect(client_id, readonly):
        ids.append((client_id, readonly))
        return b

    code = run_watchdog(settings, state, SESSION, lambda br: "DU1", connect, sent.append, send=send)
    state.close()
    return code, ids, sent


def test_the_watchdog_warns_and_closes_what_the_bridge_left_open(settings, tickets):
    b = watchdog_world(settings, tickets)
    code, ids, sent = run_the_watchdog(settings, b)
    assert code == 0
    assert ids == [(20, True), (17, False)]  # reads on its own id, acts on the bridge's id (the bridge is down)
    assert any("WATCHDOG" in m and "AAPL: the account holds +25 shares" in m for m in sent)
    assert b.closed == [("AAPL", "SELL", 25)]
    assert rows(settings)["AAPL"]["status"] == "flat"


def test_the_watchdog_only_warns_when_told_not_to_flatten(settings, tickets):
    settings.data["watchdog"]["flatten"] = False
    b = watchdog_world(settings, tickets)
    _, ids, sent = run_the_watchdog(settings, b)
    assert ids == [(20, True)] and b.closed == [] and len(sent) == 1


def test_the_watchdog_asks_a_running_bridge_to_flatten(settings, tickets):
    from ibkr_bridge.lock import single_bridge

    b = watchdog_world(settings, tickets)
    bridge = single_bridge(settings.path("state_db").with_suffix(".lock"))
    _, ids, sent = run_the_watchdog(settings, b)
    bridge.close()
    assert ids == [(20, True)] and b.closed == []
    assert (settings.root / "FLATTEN").exists()


def test_the_running_bridge_flattens_on_request(settings, tickets):
    from ibkr_bridge.cycle import Alerts
    from ibkr_bridge.runner import Day

    b = watchdog_world(settings, tickets)
    (settings.root / "FLATTEN").touch()
    state = State(settings.path("state_db"))
    sent = []
    day = Day(b, state, settings, "DU1", SESSION, list(tickets[:1]), True, sent.append, Alerts(sent.append, "[P]"),
              kill=lambda: False, load_tickets=lambda: list(tickets[:1]), clock=lambda: at(15, 50))
    day.flatten_request()
    state.close()
    assert b.closed == [("AAPL", "SELL", 25)]
    assert not (settings.root / "FLATTEN").exists() and (settings.root / "STOP").exists()


def test_the_watchdog_sees_a_position_without_seeing_the_bridges_fills(settings, tickets):
    """On its own client id IBKR shows the watchdog no fills of the bridge's: the ledger and the account's
    positions still give the open trade away."""
    b = watchdog_world(settings, tickets)
    saved, b.fill_rows = b.fill_rows, {}
    b.orders.clear()  # the stops were cancelled by hand: only the position is left
    from ibkr_bridge.watchdog import run_watchdog

    sent = []
    state = State(settings.path("state_db"))

    def connect(client_id, readonly):
        b.fill_rows = {} if readonly else saved  # the bridge's own id sees its fills again
        return b

    run_watchdog(settings, state, SESSION, lambda br: "DU1", connect, sent.append, send=True)
    state.close()
    assert any("AAPL: the account holds +25" in m for m in sent)
    assert b.closed == [("AAPL", "SELL", 25)]


def test_the_watchdog_is_quiet_when_all_is_flat(settings, tickets):
    b = FakeBroker()
    code, ids, sent = run_the_watchdog(settings, b)
    assert (code, ids, sent) == (0, [(20, True)], [])


def test_check_and_flatten_have_their_own_client_ids(settings):
    from ibkr_bridge.__main__ import _client_id

    assert _client_id(settings, "run", True) == 17
    assert _client_id(settings, "check", False) == 18
    assert _client_id(settings, "flatten", False) == 19
    assert _client_id(settings, "flatten", True) == 17  # only the bridge's id may cancel the bridge's orders


def test_the_still_open_warning_comes_minutes_after_out_by(settings, tickets):
    from ibkr_bridge.cycle import Alerts
    from ibkr_bridge.runner import Day

    b = watchdog_world(settings, tickets)
    state = State(settings.path("state_db"))
    state.update(tickets[0].id, status="working")
    sent = []
    day = Day(b, state, settings, "DU1", SESSION, list(tickets[:1]), True, sent.append, Alerts(sent.append, "[P]"),
              kill=lambda: False, load_tickets=lambda: list(tickets[:1]), clock=lambda: at(15, 51))
    assert day.end_of_day() is None
    state.close()
    assert any("still open after the out-by time" in m for m in sent)


# --- an unknown open fails closed (B12) ----------------------------------------------------------------


def test_an_entry_is_cancelled_when_todays_open_cannot_be_read(settings, tickets):
    b = FakeBroker()  # no opening prices: like a paper account without market data
    aapl = tickets[0]
    cycle(b, settings, tickets[:1], at(9, 0))
    cycle(b, settings, tickets[:1], at(9, 33))
    cycle(b, settings, tickets[:1], at(9, 49))
    assert b.cancelled == []  # 20 minutes for delayed data to arrive
    lines = cycle(b, settings, tickets[:1], at(9, 51))
    assert b.cancelled == [(aapl.id, True)]
    assert any("open could not be read by 20 minutes" in line for line in lines)


def test_a_known_open_inside_the_range_keeps_the_entry(settings, tickets):
    b = FakeBroker()
    b.opens["AAPL"] = 100.0
    cycle(b, settings, tickets[:1], at(9, 0))
    cycle(b, settings, tickets[:1], at(9, 45))
    assert b.cancelled == []


# --- the kill switch acts once (B15) -------------------------------------------------------------------


def test_the_kill_switch_cancels_once_and_says_so_once(settings, tickets):
    from ibkr_bridge.cycle import Alerts
    from ibkr_bridge.runner import Day

    b = FakeBroker()
    b.opens.update({"AAPL": 100.0, "TSLA": 100.4})
    state = State(settings.path("state_db"))
    killed = [False]
    sent = []
    clock = Steps([at(9, 0), at(9, 40), at(9, 41), at(9, 42), at(9, 43)])
    day = Day(b, state, settings, "DU1", SESSION, list(tickets), True, sent.append, Alerts(sent.append, "[P]"),
              kill=lambda: killed[0], load_tickets=lambda: list(tickets), clock=clock)
    day.one_pass()
    sent.clear()
    killed[0] = True
    for _ in range(3):
        clock.step()
        day.one_pass()
    state.close()
    assert len(b.cancelled) == 2  # one cancel per ticket, not one per pass
    assert sum("kill switch ON" in m for m in sent) == 1
    assert sum("cancelled unfilled entries for AAPL, TSLA" in m for m in sent) == 1
    killed[0] = False
    day.state = State(settings.path("state_db"))
    clock.step()
    day.one_pass()
    day.state.close()
    assert sum("kill switch off" in m for m in sent) == 1


# --- report labels and R (B23) -------------------------------------------------------------------------


def test_r_is_scaled_to_the_shares_that_filled(settings, tickets):
    from ibkr_bridge.report import r_of, report_text

    state = State(settings.path("state_db"))
    aapl = tickets[0]  # 25 shares, planned risk in riskDollars
    state.record_sent(aapl, "DU1", "paper", json.dumps(aapl.raw))
    risk = aapl.raw["riskDollars"]
    state.update(aapl.id, status="done", entry_avg=100.15, exit_avg=99.0, pnl=-risk / 2, filled=12.5)
    assert r_of(state.row(aapl.id)) == pytest.approx(-1.0)  # half filled, lost its half of the risk: -1R
    text = report_text(state.rows())
    assert "Entry slippage vs trigger" in text
    state.close()


# --- account brakes, halts and the out-by close (B17, B18) ---------------------------------------------


def test_close_only_after_a_day_loss_or_under_the_floor(settings, tickets):
    b = FakeBroker()
    b.opens.update({"AAPL": 100.0, "TSLA": 100.4})
    cycle(b, settings, tickets[:1], at(9, 0))  # the day starts at $100,000; AAPL goes out
    b.netliq = 97_900.0  # down 2.1%
    lines = cycle(b, settings, tickets, at(9, 40))
    assert len(b.placed) == 1  # TSLA is not sent
    assert b.cancelled == [(tickets[0].id, True)]  # AAPL's unfilled entries are cancelled
    assert any("Close-only" in line and "down 2.1%" in line for line in lines)


def test_close_only_without_a_reading_of_the_account(settings, tickets):
    b = FakeBroker()
    b.netliq = None
    cycle(b, settings, tickets, at(9, 0))
    assert b.placed == []


def test_the_floor(settings, tickets):
    b = FakeBroker()
    b.netliq = 1_500.0
    lines = cycle(b, settings, tickets, at(9, 0))
    assert b.placed == [] and any("under the $2,000 floor" in line for line in lines)


def _money(settings, state, netliq, send=True):
    from types import SimpleNamespace

    from ibkr_bridge.guards import money_hold

    b = FakeBroker()
    b.netliq = netliq
    p = SimpleNamespace(broker=b, account="U1", state=state, settings=settings, send=send, session="2026-12-17")
    return money_hold(p)


def test_live_floor_is_75pct_of_the_accounts_high(settings):
    settings.data["mode"] = "live"
    state = State(settings.path("state_db"))
    # A $1,500 live account trades: no fixed $2,000 floor live.
    assert _money(settings, state, 1_500.0) is None
    # A 20% drop still trades; past 25% under its $1,500 high, close-only.
    state.forget_prefix("netliq:")
    assert _money(settings, state, 1_200.0) is None
    state.forget_prefix("netliq:")
    held = _money(settings, state, 1_120.0)
    assert held and "under the $1,125 floor (75% of its $1,500 high)" in held
    # A deposit raises the high, and the floor with it.
    state.forget_prefix("netliq:")  # a new day, so the day-loss brake is not what stops it
    assert _money(settings, state, 5_000.0) is None
    state.forget_prefix("netliq:")
    held = _money(settings, state, 3_700.0)
    assert held and "under the $3,750 floor" in held
    state.close()


def test_a_dry_run_does_not_raise_the_high_and_reset_high_forgets_it(settings):
    from ibkr_bridge.__main__ import main
    from ibkr_bridge.guards import high_key

    settings.data["mode"] = "live"
    state = State(settings.state_path())  # live keeps its own ledger
    assert _money(settings, state, 9_000.0, send=False) is None
    assert state.stored_value(high_key("live", "U1")) is None
    _money(settings, state, 1_500.0)
    assert state.stored_value(high_key("live", "U1")) == 1_500.0
    state.close()
    live = settings.root / "settings.json"
    data = json.loads(live.read_text())
    data["mode"] = "live"
    live.write_text(json.dumps(data))
    assert main(["reset-high", "--settings", str(live)]) == 0
    state = State(settings.state_path())
    assert state.stored_value(high_key("live", "U1")) is None
    state.close()


def test_paper_keeps_its_fixed_floor_and_the_75pct_high_rule(settings):
    state = State(settings.path("state_db"))
    assert _money(settings, state, 100_000.0) is None
    state.forget_prefix("netliq:")
    held = _money(settings, state, 74_000.0)
    assert held and "75% of its $100,000 high" in held
    state.close()


def test_orders_per_hour_cap(settings, tickets):
    settings.data["limits"]["max_orders_per_hour"] = 6
    b = FakeBroker()
    cycle(b, settings, tickets, at(9, 0))
    assert len(b.placed) == 1  # one ticket is six legs: the cap is reached


def test_two_big_losses_pause_the_day(settings, tickets):
    state = State(settings.path("state_db"))
    risk = tickets[0].raw["riskDollars"]
    for i, t in enumerate(tickets):
        fake = parse_ticket({**t.raw, "id": f"{t.id}-old{i}", "symbol": f"OLD{'AB'[i]}"})
        state.record_sent(fake, "DU1", "paper", json.dumps(fake.raw))
        state.update(fake.id, status="done", pnl=-1.6 * risk, filled=fake.quantity, entry_avg=100.0)
    state.close()
    b = FakeBroker()
    lines = cycle(b, settings, tickets, at(9, 0))
    assert b.placed == [] and any("paused for the day" in line for line in lines)


def test_a_halted_or_far_moved_stock_is_skipped(settings, tickets):
    from ibkr_bridge.model import Quote

    b = FakeBroker()
    b.quotes["AAPL"] = Quote(price=100.2, prior_close=100.0, halted=True)
    b.quotes["TSLA"] = Quote(price=130.0, prior_close=100.0)
    lines = cycle(b, settings, tickets, at(9, 0))
    assert b.placed == []
    assert any("halted" in line for line in lines) and any("30% from yesterday's close" in line for line in lines)


def test_the_out_by_close_is_a_marketable_limit_then_market(settings, tickets):
    from ibkr_bridge.model import Quote

    b = FakeBroker()
    aapl = tickets[0]
    b.opens["AAPL"] = 100.0
    cycle(b, settings, tickets[:1], at(9, 0))
    b.fill(aapl.id, "e1", "BUY", 12, 100.2)
    b.fill(aapl.id, "e2", "BUY", 13, 100.3)
    b.positions["AAPL"] = 25
    b.quotes["AAPL"] = Quote(price=101.0)
    for minute in (46, 47, 48):
        cycle(b, settings, tickets[:1], at(15, minute))
    assert b.closed == [("AAPL", "SELL", 25, 99.99), ("AAPL", "SELL", 25, 97.97), ("AAPL", "SELL", 25)]


# --- writing fills back to the desk (B19, D4) ----------------------------------------------------------


def desk_with_my_fills(path, source=False):
    con = sqlite3.connect(path)
    extra = ", source TEXT" if source else ""
    con.execute("CREATE TABLE my_fills (alert_id TEXT PRIMARY KEY, entry REAL NOT NULL, exit REAL,"
                f" created_at TEXT NOT NULL, updated_at TEXT NOT NULL{extra})")
    con.commit()
    con.close()
    return path


def test_fills_go_to_the_desk_with_their_source_when_it_has_the_column(tmp_path):
    from ibkr_bridge.state import record_in_desk

    old = desk_with_my_fills(tmp_path / "old.db")
    new = desk_with_my_fills(tmp_path / "new.db", source=True)
    record_in_desk(old, "a1", 100.0, 101.0, source="ibkr-paper")
    record_in_desk(new, "a1", 100.0, 101.0, source="ibkr-paper")
    record_in_desk(new, "a1", 100.0, 102.0, source="ibkr-paper")
    assert sqlite3.connect(old).execute("SELECT entry, exit FROM my_fills").fetchall() == [(100.0, 101.0)]
    assert sqlite3.connect(new).execute("SELECT exit, source FROM my_fills").fetchall() == [(102.0, "ibkr-paper")]
    record_in_desk(tmp_path / "none.db", "a1", 1.0, 2.0)  # no ledger: nothing to do
    bare = tmp_path / "bare.db"
    sqlite3.connect(bare).close()
    record_in_desk(bare, "a1", 1.0, 2.0)  # an old ledger without my_fills: left alone


def test_a_busy_desk_ledger_is_retried_and_other_errors_are_raised(tmp_path, monkeypatch):
    from ibkr_bridge import state as S

    db = desk_with_my_fills(tmp_path / "desk.db")
    calls = []

    def flaky(*args):
        calls.append(1)
        if len(calls) < 3:
            raise sqlite3.OperationalError("database is locked")

    monkeypatch.setattr(S, "_write_fill", flaky)
    S.record_in_desk(db, "a1", 1.0, 2.0, pause=0)
    assert len(calls) == 3

    def broken(*args):
        raise sqlite3.OperationalError("disk I/O error")

    monkeypatch.setattr(S, "_write_fill", broken)
    with pytest.raises(sqlite3.OperationalError):
        S.record_in_desk(db, "a1", 1.0, 2.0, pause=0)


# --- live takes tickets only from the desk (B20) -------------------------------------------------------


def test_live_refuses_a_tickets_file_and_tickets_without_a_desk_alert(settings, tmp_path):
    from ibkr_bridge.__main__ import _tickets

    settings.data["mode"] = "live"
    settings.data["tickets_json"] = str(FIXTURE)
    with pytest.raises(Refusal, match="tickets_json"):
        _tickets(settings, SESSION)
    settings.data["tickets_json"] = None
    db = settings.path("desk_db")
    con = sqlite3.connect(db)
    con.execute("CREATE TABLE tickets (id TEXT, body TEXT, status TEXT)")
    con.execute("CREATE TABLE alerts (id TEXT PRIMARY KEY)")
    body = json.loads(FIXTURE.read_text())
    for t in body:
        con.execute("INSERT INTO tickets VALUES (?, ?, 'working')", (t["id"], json.dumps(t)))
    con.execute("INSERT INTO alerts VALUES (?)", (body[0]["alertId"],))
    con.commit()
    con.close()
    tickets, problems = _tickets(settings, SESSION)
    assert [t.symbol for t in tickets] == ["AAPL"]
    assert any("not in the desk's ledger" in p for p in problems)
    settings.data["mode"] = "paper"
    assert len(_tickets(settings, SESSION)[0]) == 2  # paper still takes both


# --- bracket details (B22) -----------------------------------------------------------------------------


def test_a_stop_that_rounds_onto_the_trigger_is_refused(settings):
    body = json.loads(FIXTURE.read_text())[0]
    body["entry"] = {**body["entry"], "low": 100.004, "high": 100.5}
    body["stop"] = 99.996  # below the range as written, but both round to 100.00
    t = parse_ticket(body)
    why = ticket_problems(t, settings, session=SESSION, tickets_sent_today=0, notional_sent_today=0)
    assert any("rounding" in w for w in why)


# --- shrink to the caps, never grow (D8) ---------------------------------------------------------------


def test_a_ticket_over_the_caps_is_shrunk_never_grown(settings, tickets):
    from ibkr_bridge.sizing import fit_to_caps

    aapl = tickets[0]  # 25 shares at up to 100.50, targets 12 + 13
    assert fit_to_caps(aapl, settings).ticket is aapl  # inside the caps: unchanged
    settings.data["limits"]["max_shares_per_ticket"] = 20
    fit = fit_to_caps(aapl, settings)
    assert fit.ticket.quantity == 20 and [tg.quantity for tg in fit.ticket.targets] == [10, 10]
    assert fit.ticket.raw["riskDollars"] == pytest.approx(aapl.raw["riskDollars"] * 20 / 25)
    assert "shrunk from 25 to 20" in fit.note
    settings.data["limits"]["max_shares_per_ticket"] = 500
    settings.data["limits"]["max_notional_per_ticket"] = 50  # not even one share at $100.50
    fit = fit_to_caps(aapl, settings)
    assert fit.ticket is None and "not even 1 share" in fit.note


def test_a_shrunk_ticket_that_no_longer_pays_its_costs_is_skipped(settings, tickets):
    from ibkr_bridge.sizing import fit_to_caps

    from ibkr_bridge.tickets import parse_ticket

    raw = dict(tickets[0].raw)
    raw["targets"] = [{"price": 101.5, "quantity": 12}, {"price": 107.3, "quantity": 13}]
    settings.data["limits"]["max_shares_per_ticket"] = 2  # 1 share a bracket
    # $1 a share each way on one share (1% of $100.50 caps it at $1.005), for a $1.00 reward
    fit = fit_to_caps(parse_ticket(raw), settings)
    assert fit.ticket is None and "round-trip cost" in fit.note


def test_the_shrunk_size_is_what_goes_out_and_is_noted(settings, tickets):
    settings.data["limits"]["max_shares_per_ticket"] = 20
    b = FakeBroker()
    cycle(b, settings, tickets[:1], at(9, 0))
    (_, brackets, _), = b.placed
    assert sum(br.entry.quantity for br in brackets) == 20
    row = rows(settings)["AAPL"]
    assert row["quantity"] == 20 and "shrunk from 25 to 20" in row["note"]


# --- second review: keep protection on a refused close, earlier days, partial failures -------------------


def filled_aapl(settings, tickets, b, held=25):
    """Today's AAPL ticket with both brackets filled (12 + 13) and its two stops and targets live."""
    aapl = tickets[0]
    cycle(b, settings, tickets[:1], at(9, 0))
    b.fill(aapl.id, "e1", "BUY", 12, 100.2)
    b.fill(aapl.id, "e2", "BUY", 13, 100.3)
    b.positions["AAPL"] = held
    return aapl


def test_a_refused_close_leaves_the_stops_and_targets_at_ibkr(settings, tickets):
    b = FakeBroker()
    aapl = filled_aapl(settings, tickets, b, held=20)  # you sold 5 by hand
    sent = []
    state = State(settings.path("state_db"))
    lines = run_cycle(b, state, settings, tickets[:1], "DU1", at(15, 46), send=True, kill=False, notify=sent.append)
    state.close()
    assert b.closed == [] and b.cancelled == []
    assert sorted(o.leg for o in b.orders if o.ticket_id == aapl.id) == ["s1", "s2", "t1", "t2"]
    assert any("NOT closed" in x and "still at IBKR" in x for x in lines)
    assert any("NOT closed" in m for m in sent)


def test_an_account_that_changes_during_the_cancel_gets_only_the_shares_both_agree_on(settings, tickets):
    b = FakeBroker()
    filled_aapl(settings, tickets, b, held=25)

    def sold_by_hand_while_cancelling(_tid):
        b.positions["AAPL"] = 20

    b.on_cancel = sold_by_hand_while_cancelling
    lines = cycle(b, settings, tickets[:1], at(15, 46))
    assert b.closed[0][:3] == ("AAPL", "SELL", 20)  # never more than the account holds: no short is opened
    assert any("held only" in x for x in lines)


def test_a_refused_close_of_an_earlier_days_trade_keeps_its_stop(settings, tickets):
    b = FakeBroker()
    aapl = tickets[0]
    earlier_row(settings, aapl, 25)
    b.positions["AAPL"] = 20
    b.orders.append(OpenOrder(aapl.id + "|s1", "AAPL", "SELL", 12, "PreSubmitted", "STP"))
    b.orders.append(OpenOrder(aapl.id + "|s2", "AAPL", "SELL", 13, "PreSubmitted", "STP"))
    cycle(b, settings, [], at(9, 35))
    assert b.closed == [] and b.cancelled == [] and len(b.orders) == 2


def earlier_with_gtc_stops(settings, tickets, own):
    """A trade held from yesterday (25 AAPL) with its GTC stops at IBKR, and no fills today."""
    b = FakeBroker()
    aapl = tickets[0]
    earlier_row(settings, aapl, own)
    b.positions["AAPL"] = 25
    b.orders.append(OpenOrder(aapl.id + "|s1", "AAPL", "SELL", 12, "PreSubmitted", "STP"))
    b.orders.append(OpenOrder(aapl.id + "|s2", "AAPL", "SELL", 13, "PreSubmitted", "STP"))
    return b, aapl


def test_the_watchdog_closes_an_earlier_days_trade_from_its_own_share_count(settings, tickets):
    b, aapl = earlier_with_gtc_stops(settings, tickets, 25)
    _, _, sent = run_the_watchdog(settings, b)
    assert b.closed == [("AAPL", "SELL", 25)]
    assert rows(settings)["AAPL"]["status"] == "flat"


def test_the_watchdog_leaves_an_earlier_trade_alone_when_it_cannot_tell_the_shares(settings, tickets):
    b, aapl = earlier_with_gtc_stops(settings, tickets, None)
    _, _, sent = run_the_watchdog(settings, b)
    assert b.closed == [] and b.cancelled == [] and len(b.orders) == 2  # the stops stay
    assert rows(settings)["AAPL"]["status"] == "working"
    assert any("cannot tell" in m for m in sent)


def test_the_watchdog_marks_a_ticket_flat_only_when_it_sent_a_close(settings, tickets):
    b = watchdog_world(settings, tickets)
    b.fill_rows = {}  # the ticket's own fills hold nothing: the 25 shares are not the bridge's
    state = State(settings.path("state_db"))
    state.update(tickets[0].id, status="working")
    state.close()
    _, _, sent = run_the_watchdog(settings, b)
    assert b.closed == [] and rows(settings)["AAPL"]["status"] == "working"
    assert any("did not close" in m for m in sent)


def two_open_tickets(settings, tickets):
    b = FakeBroker()
    aapl, tsla = tickets
    cycle(b, settings, tickets, at(9, 0))
    b.fill(aapl.id, "e1", "BUY", 12, 100.2)
    b.fill(tsla.id, "e1", "SELL", 5, 100.3)
    b.positions.update({"AAPL": 12, "TSLA": -5})

    def aapl_stuck(tid):
        if tid == aapl.id:
            from ibkr_bridge.model import CancelNotConfirmed

            raise CancelNotConfirmed(f"IBKR has not confirmed the cancel of {aapl.id}|s1")

    b.on_cancel = aapl_stuck
    return b


def test_flatten_goes_on_past_a_ticket_that_fails(settings, tickets):
    from ibkr_bridge.flatten import flatten_session

    b = two_open_tickets(settings, tickets)
    sent = []
    state = State(settings.path("state_db"))
    done = flatten_session(b, state, settings, "DU1", SESSION, send=True, notify=sent.append, why="by hand")
    state.close()
    assert b.closed == [("TSLA", "BUY", 5)]
    assert done.not_flattened == ["AAPL"]
    assert any("NOT flattened" in m and "AAPL" in m for m in sent)


def test_a_flatten_request_goes_on_past_a_failing_ticket_and_says_which(settings, tickets):
    from ibkr_bridge.cycle import Alerts
    from ibkr_bridge.runner import Day

    b = two_open_tickets(settings, tickets)
    (settings.root / "FLATTEN").touch()
    state = State(settings.path("state_db"))
    sent = []
    day = Day(b, state, settings, "DU1", SESSION, list(tickets), True, sent.append, Alerts(sent.append, "[P]"),
              kill=lambda: False, load_tickets=lambda: list(tickets), clock=lambda: at(11, 0))
    day.flatten_request()
    state.close()
    assert b.closed == [("TSLA", "BUY", 5)]
    assert not (settings.root / "FLATTEN").exists()
    assert any("AAPL" in m and "NOT flattened" in m for m in sent)


def test_the_watchdog_goes_on_past_a_ticket_that_fails(settings, tickets):
    b = two_open_tickets(settings, tickets)
    b.fill_rows = {k: [replace_symbol(f, s) for f in v] for (k, v), s in zip(b.fill_rows.items(), ("AAPL", "TSLA"))}
    code, _, sent = run_the_watchdog(settings, b)
    assert code == 0 and b.closed == [("TSLA", "BUY", 5)]
    assert any("could not close AAPL" in m for m in sent)
    assert not any("could not check IBKR" in m for m in sent)


def replace_symbol(f, symbol):
    from dataclasses import replace

    return replace(f, symbol=symbol)


def test_flatten_all_sessions_while_the_bridge_runs_is_passed_on(settings, tickets):
    from ibkr_bridge.cycle import Alerts
    from ibkr_bridge.runner import Day
    from ibkr_bridge.watchdog import ask_bridge_to_flatten

    b, aapl = earlier_with_gtc_stops(settings, tickets, 25)
    ask_bridge_to_flatten(settings, all_sessions=True)
    state = State(settings.path("state_db"))
    day = Day(b, state, settings, "DU1", SESSION, [], True, print, Alerts(print, "[P]"),
              kill=lambda: False, load_tickets=lambda: [], clock=lambda: at(11, 0))
    day.flatten_request()
    state.close()
    assert b.closed == [("AAPL", "SELL", 25)]


def test_a_close_after_a_missing_stop_that_does_not_fill_is_sent_again(settings, tickets):
    b = FakeBroker()
    aapl = tickets[0]
    cycle(b, settings, tickets[:1], at(9, 0))
    b.fill(aapl.id, "e1", "BUY", 12, 100.2)
    b.positions["AAPL"] = 12
    b.orders = [o for o in b.orders if o.leg != "s1"]  # the stop leg is gone
    cycle(b, settings, tickets[:1], at(10, 0))
    assert b.closed == [("AAPL", "SELL", 12)] and rows(settings)["AAPL"]["status"] == "flat"
    lines = cycle(b, settings, tickets[:1], at(10, 1))  # IBKR cancelled the close: no fill, no live order
    assert b.closed == [("AAPL", "SELL", 12)] * 2 and any("not filled" in x for x in lines)
    b.orders.append(OpenOrder(aapl.id + "|flat", "AAPL", "SELL", 12, "Submitted", "MKT"))  # this one is working
    cycle(b, settings, tickets[:1], at(10, 2))
    assert len(b.closed) == 2  # a close that is still working is left alone


def test_a_rejected_close_is_said_out_loud(settings, tickets):
    b = FakeBroker()
    aapl = tickets[0]
    cycle(b, settings, tickets[:1], at(9, 0))
    b.fill(aapl.id, "e1", "BUY", 12, 100.2)
    b.positions["AAPL"] = 12
    b.close_status = "Inactive"
    sent = []
    state = State(settings.path("state_db"))
    run_cycle(b, state, settings, tickets[:1], "DU1", at(15, 46), send=True, kill=False, notify=sent.append)
    state.close()
    assert any("REJECTED the close" in m and "code 201" in m for m in sent)


def test_a_lost_ledger_does_not_resend_a_ticket_whose_entry_was_cancelled(settings, tickets):
    b = FakeBroker()
    aapl = tickets[0]
    cycle(b, settings, tickets[:1], at(9, 0))
    b.opens["AAPL"] = 101.2  # gapped past the range: the entries are cancelled
    cycle(b, settings, tickets[:1], at(9, 35))
    assert not [o for o in b.orders if o.ticket_id == aapl.id]
    settings.path("state_db").unlink()  # broker.db is lost, and the bridge starts again
    cycle(b, settings, tickets[:1], at(10, 0))
    assert [p[0] for p in b.placed] == [aapl.id]


def test_the_day_caps_count_cancelled_tickets_after_a_lost_ledger(settings, tickets):
    from ibkr_bridge.cycle import day_totals
    from ibkr_bridge.model import AtIbkr

    b = FakeBroker()
    aapl = tickets[0]
    cycle(b, settings, tickets[:1], at(9, 0))
    b.cancel(aapl.id, entries_only=False)  # killed, then /resume
    settings.path("state_db").unlink()
    state = State(settings.path("state_db"))
    from ibkr_bridge.cycle import Clock, Pass

    p = Pass(b, state, settings, "DU1", Clock.at(at(10, 0), settings.desk_timezone()), True, print, print, [],
             todays={aapl.id: aapl.quantity * aapl.far})
    count, notional = day_totals(p, AtIbkr.read(b))
    state.close()
    assert count == 1 and notional == pytest.approx(25 * 100.5)


def test_an_earlier_ticket_that_never_filled_does_not_count_as_a_trade(settings, tickets):
    from ibkr_bridge.safety import paper_record_problems

    b = FakeBroker()
    earlier_row(settings, tickets[0], None, status="sent")  # its entry expired the day before
    cycle(b, settings, [], at(9, 35))
    state = State(settings.path("state_db"))
    found = paper_record_problems(state.rows(), settings["live"])
    state.close()
    assert rows(settings)["AAPL"]["status"] == "done"
    assert any("0 paper trade(s) filled" in p for p in found)


def test_one_ticket_failing_the_same_way_as_another_is_still_named(settings, tickets):
    from ibkr_bridge.cycle import Alerts

    b = FakeBroker()
    aapl, tsla = tickets
    cycle(b, settings, tickets, at(9, 0))
    b.fail["fills:" + aapl.id] = ConnectionError("socket dropped")
    b.fail["fills:" + tsla.id] = ConnectionError("socket dropped")
    sent = []
    state = State(settings.path("state_db"))
    run_cycle(b, state, settings, tickets, "DU1", at(10, 0), send=True, kill=False, notify=sent.append,
              alert=Alerts(sent.append, "[P]"))
    state.close()
    assert any("AAPL" in m for m in sent) and any("TSLA" in m for m in sent)


def test_a_network_error_in_the_pull_is_retried_not_a_crash(monkeypatch):
    import socket
    import urllib.error

    from ibkr_bridge import pull as P

    for err in (urllib.error.URLError("Name or service not known"), socket.timeout("timed out"),
                ConnectionResetError("reset")):
        def broken(*_a, err=err, **_k):
            raise err

        monkeypatch.setattr(P.urllib.request, "urlopen", broken)
        with pytest.raises(P.PullError):
            P._get("https://api.github.com/x", "token")


def test_a_failed_pull_names_the_trades_still_open_from_earlier_days(settings, tickets, monkeypatch):
    from ibkr_bridge import __main__ as M
    from ibkr_bridge import notify as N
    from ibkr_bridge import pull as P

    def broken(*a, **k):
        raise P.PullError("no ledger yet")

    sent = []
    monkeypatch.setattr(P, "pull", broken)
    monkeypatch.setattr(N, "telegram", lambda env: sent.append)
    settings.data["telegram"] = True
    earlier_row(settings, tickets[0], 25)
    assert M._pull(settings, {}, SESSION, None) == M.EXIT_NO_LEDGER
    assert any("AAPL" in m and "2026-12-15" in m for m in sent)


def test_a_manage_only_day_closes_earlier_trades_and_sends_nothing(settings, tickets):
    from ibkr_bridge.cycle import Alerts
    from ibkr_bridge.runner import EXIT_OK, Day

    b, aapl = earlier_with_gtc_stops(settings, tickets, 25)
    state = State(settings.path("state_db"))
    clock = Steps([at(9, 35), at(9, 36), at(15, 31)])
    sent = []
    day = Day(b, state, settings, "DU1", SESSION, [], True, sent.append, Alerts(sent.append, "[P]"),
              kill=lambda: False, load_tickets=lambda: [], clock=clock, hold="no morning ledger today")

    def sleep(_):
        if clock.i == 0:
            b.fill(aapl.id, "flat", "SELL", 25, 99.0)
            b.positions["AAPL"] = 0
        clock.step()

    assert day.run(sleep) == EXIT_OK
    state.close()
    assert b.placed == [] and b.closed == [("AAPL", "SELL", 25)]
    assert rows(settings)["AAPL"]["status"] == "done"


def test_the_day_is_not_called_flat_while_an_earlier_trade_is_still_open(settings, tickets):
    from ibkr_bridge.cycle import Alerts
    from ibkr_bridge.runner import Day

    b, _ = earlier_with_gtc_stops(settings, tickets, None)
    state = State(settings.path("state_db"))
    sent = []
    day = Day(b, state, settings, "DU1", SESSION, [], True, sent.append, Alerts(sent.append, "[P]"),
              kill=lambda: False, load_tickets=lambda: [], clock=lambda: at(15, 40))
    assert day.end_of_day() is None
    state.close()
    assert any("still open" in m and "AAPL" in m for m in sent)
    assert not any("flat" in m for m in sent)


def test_manage_only_with_nothing_left_open_stops_without_connecting(settings, tickets, monkeypatch):
    from ibkr_bridge import __main__ as M
    from ibkr_bridge import ib as I

    def no_connection(*_a, **_k):
        raise AssertionError("connected to IBKR with nothing to manage")

    monkeypatch.setattr(I, "IbBroker", no_connection)
    settings_file = str(settings.root / "settings.json")
    assert M.main(["run", "--manage-only", "--settings", settings_file]) == M.EXIT_NO_LEDGER
    assert M.main(["cycle", "--manage-only", "--settings", settings_file]) == M.EXIT_REFUSED
    earlier_row(settings, tickets[0], 25)
    assert M._left_open(settings, SESSION) == "AAPL from 2026-12-15"


def test_the_watchdog_closes_todays_ticket_missing_from_a_lost_ledger(settings, tickets):
    b = watchdog_world(settings, tickets)
    settings.path("state_db").unlink()  # broker.db lost: the entry filled today tells the watchdog it is today's
    run_the_watchdog(settings, b)
    assert b.closed == [("AAPL", "SELL", 25)]
