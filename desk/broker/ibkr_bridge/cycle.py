"""One pass of the bridge: send today's new tickets, watch the ones already sent, and get flat by the out-by time.

Run it every few minutes through the session (`python -m ibkr_bridge run`), or once from a scheduler
(`python -m ibkr_bridge cycle`). Every step is safe to repeat: tickets are keyed by id, and orders carry the
ticket id as their IBKR order reference.

What it does, in order:
1. Kill switch (the desk's `npm run desk -- kill`, or a file named STOP next to settings.json): cancels every
   unfilled entry and sends nothing new. Stops and targets on filled shares stay at the broker.
2. Sends today's tickets that pass every check in safety.py, from `place_from_ny` until
   `no_new_entries_after`.
3. For each ticket already sent:
   - an entry still unfilled after the open, when the stock opened past the far end of the range, is
     cancelled (the paper engine calls that "expired");
   - an entry still unfilled at `no_new_entries_after` is cancelled;
   - at the ticket's out-by time, every order left is cancelled and what the bridge holds for that ticket
     is closed at market. Only the ticket's own shares: the bridge never touches other positions;
   - once flat, the trade's average entry, exit and P&L are recorded (and copied to the desk's my_fills).
"""

from __future__ import annotations

import json
from dataclasses import dataclass
from datetime import datetime, time
from typing import Callable
from zoneinfo import ZoneInfo

from . import orders as O
from .safety import ticket_problems
from .settings import Settings
from .state import State, record_in_desk
from .model import AtIbkr, Broker, FillRow, OpenOrder, Tally, UnknownStock, of_ticket, ref, tally  # noqa: F401
from .tickets import Ticket

NY = ZoneInfo("America/New_York")
MARKET_OPEN = time(9, 30)


def hhmm(s: str) -> time:
    h, m = s.split(":")
    return time(int(h), int(m))


@dataclass
class Clock:
    ny: datetime
    desk: datetime

    @classmethod
    def at(cls, when: datetime, desk_tz: str) -> "Clock":
        return cls(when.astimezone(NY), when.astimezone(ZoneInfo(desk_tz)))

    @property
    def session(self) -> str:
        return self.ny.date().isoformat()


class Alerts:
    """Sends each kind of problem to Telegram once per run, so an error that repeats every pass rings once."""

    def __init__(self, notify: Callable[[str], None], prefix: str):
        self.notify = notify
        self.prefix = prefix
        self.seen: set[str] = set()

    def __call__(self, kind: str, text: str) -> None:
        if kind in self.seen:
            return
        self.seen.add(kind)
        self.notify(f"{self.prefix} {text}")


def error_kind(e: BaseException) -> str:
    return type(e).__name__


@dataclass
class Pass:
    """What one pass works with."""

    broker: Broker
    state: State
    settings: Settings
    account: str
    clock: Clock
    send: bool
    notify: Callable[[str], None]
    alert: Alerts
    report: list[str]

    @property
    def session(self) -> str:
        return self.clock.session

    @property
    def mode(self) -> str:
        return self.settings["mode"].upper()

    @property
    def cutoff(self) -> time:
        return hhmm(self.settings["times"]["no_new_entries_after"])

    def say(self, text: str) -> None:
        self.report.append(text)

    def act(self, text: str, ticket_id: str | None = None) -> None:
        """An action on the account: printed, logged, and sent to Telegram."""
        self.say(text if self.send else f"(dry run) would: {text}")
        if self.send:
            self.state.log("action", text, ticket_id)
            self.notify(f"[{self.mode} IBKR] {text}")

    def failed(self, what: str, e: Exception, ticket_id: str | None = None) -> None:
        """One step failed: say so, log it, alert once per kind of error, and carry on with the rest."""
        text = f"ERROR {what}: {error_kind(e)}: {e}"
        self.say(text)
        try:
            self.state.log("error", text, ticket_id)
        except Exception:  # noqa: BLE001  (the ledger itself may be the problem)
            pass
        self.alert(f"{what.split(' ')[0]}:{error_kind(e)}", f"ERROR {what}: {e}. The bridge keeps running.")


def run_cycle(
    broker: Broker,
    state: State,
    settings: Settings,
    tickets: list[Ticket],
    account: str,
    when: datetime,
    *,
    send: bool,
    kill: bool,
    notify: Callable[[str], None] = lambda _t: None,
    alert: Alerts | None = None,
    hold: str | None = None,
) -> list[str]:
    """One pass. `hold` is a reason to send no new tickets (a mismatch found at startup); sent ones are still
    managed."""
    p = Pass(
        broker, state, settings, account, Clock.at(when, settings.desk_timezone()), send, notify,
        alert or Alerts(notify, f"[{settings['mode'].upper()} IBKR]"), [],
    )
    by_id = {t.id: t for t in tickets}
    if send:
        settle_interrupted_sends(p)
    if kill:
        kill_switch(p)
    send_new(p, tickets, kill, hold)
    for row in state.db.execute(
        "SELECT * FROM sent WHERE session = ? AND status IN ('sent', 'working', 'flat')", (p.session,)
    ).fetchall():
        try:
            watch(p, row, by_id.get(row["ticket_id"]))
        except Exception as e:  # noqa: BLE001  (one ticket's trouble must not stop the others)
            p.failed(f"watching {row['symbol']}", e, row["ticket_id"])
    if not p.report:
        p.say(f"{p.session}: nothing to do.")
    return p.report


def settle_interrupted_sends(p: Pass) -> None:
    """A row still "sending" means the bridge stopped between writing it and confirming the orders. IBKR
    decides what happened: orders or fills there mean it was sent; none means nothing reached IBKR. It is
    never sent again either way."""
    rows = [r for r in p.state.rows(p.session) if r["status"] == "sending"]
    if not rows:
        return
    at_ibkr = AtIbkr.read(p.broker)
    for row in rows:
        tid, symbol = row["ticket_id"], row["symbol"]
        if at_ibkr.knows(tid):
            p.state.update(tid, status="sent", note="send was interrupted; its orders are at IBKR")
            p.act(f"{symbol}: the send was interrupted, but its orders reached IBKR; managing them as usual", tid)
        else:
            p.state.update(tid, status="rejected", note="send was interrupted before anything reached IBKR")
            p.act(f"{symbol}: the send was interrupted before anything reached IBKR; it will not be sent again", tid)


def kill_switch(p: Pass) -> None:
    for row in p.state.rows(p.session, open_only=True):
        try:
            if p.send:
                p.broker.cancel(row["ticket_id"], entries_only=True)
            p.act(f"kill switch: cancel unfilled entries for {row['symbol']}", row["ticket_id"])
        except Exception as e:  # noqa: BLE001
            p.failed(f"cancelling {row['symbol']}", e, row["ticket_id"])


def send_new(p: Pass, tickets: list[Ticket], kill: bool, hold: str | None) -> None:
    times = p.settings["times"]
    if kill:
        p.say("Kill switch is on: no new orders.")
        return
    if not (p.clock.ny.time() >= hhmm(times["place_from_ny"]) and p.clock.desk.time() < p.cutoff):
        p.say(f"Outside the sending window ({times['place_from_ny']} NY to {p.cutoff:%H:%M} desk time).")
        return
    waiting = [t for t in tickets if not p.state.was_sent(t.id)]
    if not waiting:
        return
    if hold:
        p.say(f"New tickets are on hold: {hold}")
        return
    at_ibkr = AtIbkr.read(p.broker)
    for t in waiting:
        try:
            if at_ibkr.knows(t.id):
                adopt(p, t)
            else:
                send_one(p, t, at_ibkr)
        except UnknownStock as e:
            p.state.record_skipped(t, p.account, p.settings["mode"], str(e))
            p.say(f"skip {t.symbol} ({t.id}): {e}")
            p.alert(f"unknown:{t.id}", f"skipped {t.symbol}: {e}. Nothing was sent for it.")
        except Exception as e:  # noqa: BLE001
            p.failed(f"sending {t.symbol}", e, t.id)


def adopt(p: Pass, t: Ticket) -> None:
    """IBKR already has this ticket's orders or fills, but the bridge's ledger does not (it was lost, or a
    crash came before it was written). Record it and manage it; never send it again."""
    if p.send:
        p.state.record_sent(t, p.account, p.settings["mode"], json.dumps(t.raw), note="found at IBKR, not sent again")
    p.act(f"{t.symbol}: its orders are already at IBKR; not sending it again, managing what is there", t.id)


def day_totals(p: Pass, at_ibkr: AtIbkr) -> tuple[int, float]:
    """Tickets and entry dollars sent today: the larger of the bridge's ledger and what IBKR shows, so a lost
    ledger cannot reset the day's caps."""
    count, notional = p.state.day_totals(p.session)
    b_count, b_notional = at_ibkr.day_totals()
    return max(count, b_count), max(notional, b_notional)


def send_one(p: Pass, t: Ticket, at_ibkr: AtIbkr) -> None:
    count, notional = day_totals(p, at_ibkr)
    problems = ticket_problems(t, p.settings, session=p.session, tickets_sent_today=count, notional_sent_today=notional)
    if problems:
        p.say(f"skip {t.symbol} ({t.id}): " + "; ".join(problems))
        return
    brackets = O.brackets_for(t)
    if p.send:
        p.broker.qualify(t.symbol)
        p.state.record_sending(t, p.account, p.settings["mode"], json.dumps(t.raw))
        ids = p.broker.place(t, brackets, p.account)
        p.state.update(t.id, status="sent")
        p.state.log("sent", f"order ids {ids}", t.id)
    p.act("send " + O.describe(t, brackets), t.id)


def watch(p: Pass, row, t: Ticket | None) -> None:
    """One ticket already sent today: note fills, cancel late entries, and get flat by the out-by time."""
    tid, symbol = row["ticket_id"], row["symbol"]
    long = t.long if t else json.loads(row["body"]).get("action") == "buy"
    out_by = hhmm(t.out_by) if t else p.cutoff
    tl = tally(p.broker.fills(tid), long)
    now_desk = p.clock.desk.time()

    if row["status"] == "sent" and tl.entry_qty > 0:
        p.state.update(tid, status="working", entry_avg=tl.entry_avg)
        p.act(f"{symbol} entry filled: {tl.entry_qty:g} at {tl.entry_avg:.2f}", tid)

    if now_desk >= out_by and row["status"] != "flat":
        if p.send:
            p.broker.cancel(tid, entries_only=False)
        held = p.broker.position(symbol, p.account)
        # Close only this ticket's shares, and never more than the account actually holds.
        qty = int(min(abs(tl.net), abs(held))) if (held > 0) == long and held != 0 else 0
        if qty > 0:
            if p.send:
                p.broker.close(tid, symbol, "SELL" if long else "BUY", qty, p.account)
            p.act(f"{symbol} out-by time: cancel what is left, close {qty} at market", tid)
            if p.send:
                p.state.update(tid, status="flat")
            return
        if p.send:
            p.state.update(tid, status="done" if tl.entry_qty else "expired",
                           note=None if tl.entry_qty else "no fill by the out-by time")
        p.act(f"{symbol} out-by time: nothing held, orders cancelled", tid)
        return

    if tl.entry_qty == 0:
        far = t.far if t else None
        expired_reason = None
        if now_desk >= p.cutoff:
            expired_reason = f"no fill by {p.cutoff:%H:%M}"
        elif t and p.clock.ny.time() > MARKET_OPEN:
            opened = p.broker.session_open(symbol, p.session)
            if opened is not None and far is not None and ((opened > far) if long else (opened < far)):
                expired_reason = f"opened at {opened:.2f}, past the far end {far:.2f}"
        if expired_reason:
            if p.send:
                p.broker.cancel(tid, entries_only=True)
                p.state.update(tid, status="expired", note=expired_reason)
            p.act(f"{symbol} entry cancelled: {expired_reason}", tid)
        return

    quantity = t.quantity if t else row["quantity"]
    entries_done = tl.entry_qty >= quantity or now_desk >= p.cutoff or row["status"] == "flat"
    if tl.net == 0 and entries_done:
        if p.send:
            p.state.update(tid, status="done", entry_avg=tl.entry_avg, exit_avg=tl.exit_avg, pnl=tl.pnl)
            if p.settings["record_fills_in_desk"] and p.settings.path("desk_db"):
                record_in_desk(p.settings.path("desk_db"), row["alert_id"], tl.entry_avg, tl.exit_avg)
        p.act(f"{symbol} closed: in {tl.entry_avg:.2f}, out {tl.exit_avg:.2f}, P&L ${tl.pnl:,.2f}", tid)
