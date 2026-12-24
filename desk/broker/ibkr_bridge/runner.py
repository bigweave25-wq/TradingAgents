"""The trading day: run a pass every minute until every ticket is past its out-by time and flat.

Nothing in here may end the day early by accident. Each step (phone commands, reading tickets, the pass
itself, the end-of-day check) runs inside `guarded`: an error is printed, sent to Telegram once per kind,
and the loop carries on, so the out-by close still runs. A lost connection is retried on the next pass.
"""

from __future__ import annotations

import json
import traceback
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from typing import Callable, TypeVar
from zoneinfo import ZoneInfo

from . import calendar as cal
from .cycle import NY, Alerts, error_kind, hhmm, run_cycle
from .settings import Settings
from .state import State
from .tickets import Ticket

T = TypeVar("T")

# Exit codes. systemd restarts the bridge only after a crash (an uncaught error exits 1), never after these.
EXIT_OK = 0
EXIT_NO_CONNECTION = 2
EXIT_REFUSED = 3
EXIT_NO_LEDGER = 4
EXIT_ALREADY_RUNNING = 5
EXIT_PAST_OUT_BY = 6


def guarded(step: Callable[[], T], label: str, alert: Alerts) -> T | None:
    """Runs one step of the loop. An error is printed and alerted (once per kind), never raised."""
    try:
        return step()
    except Exception as e:  # noqa: BLE001  (the loop must outlive any one step)
        print(f"ERROR in {label}: {error_kind(e)}: {e}")
        traceback.print_exc()
        alert(f"{label}:{error_kind(e)}", f"ERROR in {label}: {error_kind(e)}: {e}. The bridge keeps running.")
        return None


@dataclass
class Day:
    broker: object
    state: State
    settings: Settings
    account: str
    session: str
    tickets: list[Ticket]
    send: bool
    notify: Callable[[str], None]
    alert: Alerts
    kill: Callable[[], bool]
    load_tickets: Callable[[], list[Ticket]]
    phone: object | None = None
    every: int = 60
    clock: Callable[[], datetime] = lambda: datetime.now(timezone.utc)
    warned_still_open: bool = field(default=False)
    # Why no new tickets are sent today (a mismatch found at startup), or None.
    hold: str | None = None
    # The kill switch as last seen, to say once when it changes.
    kill_was: bool | None = None
    # `run --repull`: fetches a newer morning ledger from GitHub; called each pass until place_from_ny.
    repull: Callable[[], None] | None = None

    @property
    def mode(self) -> str:
        return self.settings["mode"].upper()

    def say(self, line: str, stamp: datetime | None = None) -> None:
        print(f"{(stamp or self.clock()).astimezone(NY):%H:%M:%S} ET  {line}")

    def one_pass(self) -> None:
        if not self.broker.ensure_connected():
            self.say("Lost the connection to IB Gateway and could not reconnect; trying again next pass.")
            self.alert("connection", "lost the connection to IB Gateway and could not reconnect yet. Stops and"
                       " targets are still held at IBKR. The bridge keeps trying.")
            return
        stamp = self.clock()
        kill = self.kill()
        self.kill_changed(kill)
        for line in run_cycle(self.broker, self.state, self.settings, self.tickets, self.account, stamp,
                              send=self.send, kill=kill, notify=self.notify, alert=self.alert,
                              hold=self.hold):
            self.say(line, stamp)

    def kill_changed(self, kill: bool) -> None:
        """One message when the kill switch turns on or off (including on at start), not one per pass."""
        if kill == self.kill_was or (self.kill_was is None and not kill):
            self.kill_was = kill
            return
        self.kill_was = kill
        self.notify(f"[{self.mode} IBKR] kill switch " + ("ON: no new tickets; unfilled entries are cancelled."
                                                          " Stops and targets stay at IBKR." if kill else "off."))

    def before_placing(self) -> bool:
        return self.clock().astimezone(NY).time() < hhmm(self.settings["times"]["place_from_ny"])

    def reload_tickets(self) -> None:
        self.tickets[:] = self.load_tickets()

    def last_out_by(self) -> str:
        """The latest out-by time of today's tickets (desk time), worked out again on every pass; on an
        early-close day none is later than 15 minutes before the close."""
        times = [t.out_by for t in self.tickets] + [r["body_out_by"] for r in self.open_rows() if r["body_out_by"]]
        last = hhmm(max(times, default=self.settings["times"]["no_new_entries_after"]))
        return f"{cal.out_by(self.session, last, self.settings.desk_timezone()):%H:%M}"

    def open_rows(self) -> list[dict]:
        out = []
        for r in self.state.rows(self.session, unfinished=True):
            body = json.loads(r["body"])
            out.append({**dict(r), "body_out_by": (body.get("timeLimit") or {}).get("outBy")})
        return out

    def end_of_day(self) -> int | None:
        """None to keep going, or the exit code once the day is over."""
        local = self.clock().astimezone(ZoneInfo(self.settings.desk_timezone()))
        last = hhmm(self.last_out_by())
        past = datetime.combine(local.date(), last, tzinfo=local.tzinfo)
        # Trades held from earlier days count too: the day is not "flat" while one of them is open.
        open_rows = self.open_rows() + [dict(r) for r in self.state.earlier_unfinished(self.session)]
        if local < past:
            return None
        if not open_rows:
            self.say("Past the out-by time and flat. Done for today.")
            self.notify(f"[{self.mode} IBKR] done for {self.session}, flat.\n\n{self.summary()}")
            return EXIT_OK
        warn_after = timedelta(minutes=self.settings["times"]["still_open_warning_minutes"])
        if local >= past + warn_after and not self.warned_still_open:
            self.warned_still_open = True
            names = ", ".join(f"{r['symbol']} ({r['status']})" for r in open_rows)
            self.notify(f"[{self.mode} IBKR] WARNING: still open after the out-by time: {names}. The bridge keeps"
                        " trying to close. Check IBKR Mobile.")
        if local >= past + timedelta(minutes=30):
            self.say("30 minutes past the out-by time: stopping. Check `status` and IBKR for anything left open.")
            self.notify(f"[{self.mode} IBKR] WARNING: stopped 30 minutes past the out-by time with something still"
                        f" open. Check IBKR Mobile.\n\n{self.summary()}")
            return EXIT_PAST_OUT_BY
        return None

    def summary(self) -> str:
        from .report import report_text

        rows = self.state.rows(self.session)
        return report_text(rows) if rows else "Nothing sent today."

    def run(self, sleep: Callable[[float], object]) -> int:
        while True:
            if self.phone is not None:
                guarded(self.phone_commands, "phone command", self.alert)
            guarded(self.flatten_request, "flatten request", self.alert)
            if self.repull is not None and self.before_placing():
                guarded(self.repull, "pulling a newer ledger", self.alert)
            guarded(self.reload_tickets, "reading tickets", self.alert)
            guarded(self.one_pass, "pass", self.alert)
            code = guarded(self.end_of_day, "end-of-day check", self.alert)
            if code is not None:
                return code
            sleep(self.every)

    def flatten_request(self) -> None:
        """A FLATTEN file (left by `flatten --send` or the watchdog while the bridge runs): close everything
        today (or, when the file says "all", earlier days' tickets too), turn the kill switch on, and remove
        the file. A ticket that could not be closed is named; the bridge keeps managing it."""
        from .flatten import flatten_session
        from .watchdog import FLATTEN_FILE

        request = self.settings.root / FLATTEN_FILE
        if not request.exists():
            return
        everything = request.read_text().strip() == "all"
        (self.settings.root / "STOP").touch()
        done = flatten_session(self.broker, self.state, self.settings, self.account, self.session,
                               send=self.send, notify=self.notify, why="on request", all_sessions=everything)
        request.unlink(missing_ok=True)
        self.notify(f"[{self.mode} IBKR] {done.summary()} The kill switch is ON.")

    def phone_commands(self) -> None:
        from .flatten import flatten_session

        stop_file = self.settings.root / "STOP"
        for cmd in self.phone.poll():
            if cmd == "/stop":
                stop_file.touch()
                self.phone.reply("Kill switch ON: unfilled entries will be cancelled; stops stay at IBKR. /resume to undo.")
            elif cmd == "/resume":
                stop_file.unlink(missing_ok=True)
                still = (" (Still ON: the desk's own kill switch, or a third Kill switch tap today, holds it.)"
                         if self.kill() else "")
                self.phone.reply("Kill switch off." + still)
            elif cmd == "/flatten":
                stop_file.touch()
                done = flatten_session(self.broker, self.state, self.settings, self.account, self.session,
                                       send=True, notify=self.notify, why="from Telegram")
                self.phone.reply(f"{done.summary()} The kill switch is ON.")
            elif cmd == "/status":
                pos = ", ".join(self.broker.positions_text(self.account)) or "none"
                self.phone.reply(f"{self.mode} {self.account}, kill switch {'ON' if self.kill() else 'off'}\n"
                                 f"Positions: {pos}\n\n{self.summary()}")
