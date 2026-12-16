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
from typing import Callable, Protocol
from zoneinfo import ZoneInfo

from . import orders as O
from .safety import ticket_problems
from .settings import Settings
from .state import State, record_in_desk
from .tickets import Ticket

NY = ZoneInfo("America/New_York")
MARKET_OPEN = time(9, 30)


@dataclass(frozen=True)
class FillRow:
    ref: str
    action: str  # "BUY" | "SELL"
    shares: float
    price: float
    commission: float = 0.0


class Broker(Protocol):
    def qualify(self, symbol: str) -> None: ...  # raises UnknownStock
    def place(self, t: Ticket, brackets: list[O.Bracket], account: str) -> list[int]: ...
    def cancel(self, ticket_id: str, entries_only: bool) -> int: ...
    def fills(self, ticket_id: str) -> list[FillRow]: ...
    def position(self, symbol: str, account: str) -> float: ...
    def session_open(self, symbol: str, session: str) -> float | None: ...
    def close(self, ticket_id: str, symbol: str, action: str, quantity: int, account: str) -> None: ...


def ref(ticket_id: str, leg: str) -> str:
    """The IBKR order reference: the ticket id, a bar, and the leg (e1, t1, s1, e2, ..., flat)."""
    return f"{ticket_id}|{leg}"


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


@dataclass
class Tally:
    entry_qty: float
    exit_qty: float
    entry_avg: float | None
    exit_avg: float | None
    pnl: float

    @property
    def net(self) -> float:
        return self.entry_qty - self.exit_qty


def tally(fills: list[FillRow], long: bool) -> Tally:
    open_side = "BUY" if long else "SELL"
    ins = [f for f in fills if f.action == open_side]
    outs = [f for f in fills if f.action != open_side]
    qi, qo = sum(f.shares for f in ins), sum(f.shares for f in outs)
    vi, vo = sum(f.shares * f.price for f in ins), sum(f.shares * f.price for f in outs)
    # P&L only means something on the shares that have both an entry and an exit.
    matched = min(qi, qo)
    pnl = 0.0
    if matched and qi and qo:
        pnl = (vo / qo - vi / qi) * matched * (1 if long else -1)
    pnl -= sum(f.commission for f in fills)
    return Tally(qi, qo, vi / qi if qi else None, vo / qo if qo else None, round(pnl, 2))


class UnknownStock(RuntimeError):
    """IBKR does not know the symbol. The ticket is skipped; nothing was sent."""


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
) -> list[str]:
    p = Pass(
        broker, state, settings, account, Clock.at(when, settings.desk_timezone()), send, notify,
        alert or Alerts(notify, f"[{settings['mode'].upper()} IBKR]"), [],
    )
    by_id = {t.id: t for t in tickets}
    if kill:
        kill_switch(p)
    send_new(p, tickets, kill)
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


def kill_switch(p: Pass) -> None:
    for row in p.state.rows(p.session, open_only=True):
        try:
            if p.send:
                p.broker.cancel(row["ticket_id"], entries_only=True)
            p.act(f"kill switch: cancel unfilled entries for {row['symbol']}", row["ticket_id"])
        except Exception as e:  # noqa: BLE001
            p.failed(f"cancelling {row['symbol']}", e, row["ticket_id"])


def send_new(p: Pass, tickets: list[Ticket], kill: bool) -> None:
    times = p.settings["times"]
    if kill:
        p.say("Kill switch is on: no new orders.")
        return
    if not (p.clock.ny.time() >= hhmm(times["place_from_ny"]) and p.clock.desk.time() < p.cutoff):
        p.say(f"Outside the sending window ({times['place_from_ny']} NY to {p.cutoff:%H:%M} desk time).")
        return
    for t in tickets:
        if p.state.was_sent(t.id):
            continue
        try:
            send_one(p, t)
        except UnknownStock as e:
            p.state.record_skipped(t, p.account, p.settings["mode"], str(e))
            p.say(f"skip {t.symbol} ({t.id}): {e}")
            p.alert(f"unknown:{t.id}", f"skipped {t.symbol}: {e}. Nothing was sent for it.")
        except Exception as e:  # noqa: BLE001
            p.failed(f"sending {t.symbol}", e, t.id)


def send_one(p: Pass, t: Ticket) -> None:
    count, notional = p.state.day_totals(p.session)
    problems = ticket_problems(t, p.settings, session=p.session, tickets_sent_today=count, notional_sent_today=notional)
    if problems:
        p.say(f"skip {t.symbol} ({t.id}): " + "; ".join(problems))
        return
    brackets = O.brackets_for(t)
    if p.send:
        p.broker.qualify(t.symbol)
        ids = p.broker.place(t, brackets, p.account)
        p.state.record_sent(t, p.account, p.settings["mode"], json.dumps(t.raw))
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
