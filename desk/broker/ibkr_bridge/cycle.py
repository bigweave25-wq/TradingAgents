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
) -> list[str]:
    clock = Clock.at(when, settings.desk_timezone())
    session = clock.session
    report: list[str] = []
    say = report.append
    mode = settings["mode"].upper()
    cutoff = hhmm(settings["times"]["no_new_entries_after"])

    def act(text: str, ticket_id: str | None = None) -> None:
        line = text if send else f"(dry run) would: {text}"
        say(line)
        if send:
            state.log("action", text, ticket_id)
            notify(f"[{mode} IBKR] {text}")

    by_id = {t.id: t for t in tickets}

    # 1. Kill switch.
    if kill:
        for row in state.rows(session, open_only=True):
            if send:
                broker.cancel(row["ticket_id"], entries_only=True)
            act(f"kill switch: cancel unfilled entries for {row['symbol']}", row["ticket_id"])

    # 2. New tickets.
    opens_ok = clock.ny.time() >= hhmm(settings["times"]["place_from_ny"]) and clock.desk.time() < cutoff
    if kill:
        say("Kill switch is on: no new orders.")
    elif not opens_ok:
        say(f"Outside the sending window ({settings['times']['place_from_ny']} NY to {cutoff:%H:%M} desk time).")
    else:
        for t in tickets:
            if state.was_sent(t.id):
                continue
            count, notional = state.day_totals(session)
            problems = ticket_problems(t, settings, session=session, tickets_sent_today=count, notional_sent_today=notional)
            if problems:
                say(f"skip {t.symbol} ({t.id}): " + "; ".join(problems))
                continue
            brackets = O.brackets_for(t)
            if send:
                ids = broker.place(t, brackets, account)
                state.record_sent(t, account, settings["mode"], json.dumps(t.raw))
                state.log("sent", f"order ids {ids}", t.id)
            act("send " + O.describe(t, brackets), t.id)

    # 3. Tickets already sent today.
    for row in state.db.execute(
        "SELECT * FROM sent WHERE session = ? AND status IN ('sent', 'working', 'flat')", (session,)
    ).fetchall():
        tid, symbol = row["ticket_id"], row["symbol"]
        t = by_id.get(tid)
        long = t.long if t else json.loads(row["body"]).get("action") == "buy"
        out_by = hhmm(t.out_by) if t else cutoff
        tl = tally(broker.fills(tid), long)

        if row["status"] == "sent" and tl.entry_qty > 0:
            state.update(tid, status="working", entry_avg=tl.entry_avg)
            act(f"{symbol} entry filled: {tl.entry_qty:g} at {tl.entry_avg:.2f}", tid)

        if clock.desk.time() >= out_by and row["status"] != "flat":
            if send:
                broker.cancel(tid, entries_only=False)
            held = broker.position(symbol, account)
            # Close only this ticket's shares, and never more than the account actually holds.
            qty = int(min(abs(tl.net), abs(held))) if (held > 0) == long and held != 0 else 0
            if qty > 0:
                if send:
                    broker.close(tid, symbol, "SELL" if long else "BUY", qty, account)
                act(f"{symbol} out-by time: cancel what is left, close {qty} at market", tid)
                if send:
                    state.update(tid, status="flat")
                continue
            if send:
                state.update(tid, status="done" if tl.entry_qty else "expired",
                             note=None if tl.entry_qty else "no fill by the out-by time")
            act(f"{symbol} out-by time: nothing held, orders cancelled", tid)
            continue

        if tl.entry_qty == 0:
            far = t.far if t else None
            expired_reason = None
            if clock.desk.time() >= cutoff:
                expired_reason = f"no fill by {cutoff:%H:%M}"
            elif t and clock.ny.time() > MARKET_OPEN:
                opened = broker.session_open(symbol, session)
                if opened is not None and far is not None and ((opened > far) if long else (opened < far)):
                    expired_reason = f"opened at {opened:.2f}, past the far end {far:.2f}"
            if expired_reason:
                if send:
                    broker.cancel(tid, entries_only=True)
                    state.update(tid, status="expired", note=expired_reason)
                act(f"{symbol} entry cancelled: {expired_reason}", tid)
            continue

        quantity = t.quantity if t else row["quantity"]
        entries_done = tl.entry_qty >= quantity or clock.desk.time() >= cutoff or row["status"] == "flat"
        if tl.net == 0 and entries_done:
            if send:
                state.update(tid, status="done", entry_avg=tl.entry_avg, exit_avg=tl.exit_avg, pnl=tl.pnl)
                if settings["record_fills_in_desk"] and settings.path("desk_db"):
                    record_in_desk(settings.path("desk_db"), row["alert_id"], tl.entry_avg, tl.exit_avg)
            act(f"{symbol} closed: in {tl.entry_avg:.2f}, out {tl.exit_avg:.2f}, P&L ${tl.pnl:,.2f}", tid)

    if not report:
        say(f"{session}: nothing to do.")
    return report
