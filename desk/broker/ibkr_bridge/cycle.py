"""One pass of the bridge: send today's new tickets, watch the ones already sent, and get flat by the out-by time.

Run it every few minutes through the session (`python -m ibkr_bridge run`), or once from a scheduler
(`python -m ibkr_bridge cycle`). Every step is safe to repeat: tickets are keyed by id, and orders carry the
ticket id as their IBKR order reference.

What it does, in order:
1. Kill switch (the desk's `npm run desk -- kill`, a file named STOP next to settings.json, or a Kill switch tap
   on your phone seen on GitHub, see phone_kill.py): cancels every unfilled entry and sends nothing new. Stops and targets on filled shares stay at the broker.
2. Sends today's tickets that pass every check in safety.py and guards.py, from `place_from_ny` until
   `no_new_entries_after` (earlier on an early-close day; nothing on a market holiday, see calendar.py).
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
from dataclasses import dataclass, field
from datetime import datetime, time
from typing import Callable
from zoneinfo import ZoneInfo

from . import calendar as cal
from . import orders as O
from .safety import ticket_problems
from .settings import Settings
from .state import SETTLED, State, record_in_desk
from .close import close_ticket
from .sizing import Room, fit_to_caps
from .guards import (
    day_trade_hold, half_size, losses_hold, money_hold, pace_hold, past_the_range, quote_problems,
)
from .model import AtIbkr, Broker, FillRow, OpenOrder, Tally, UnknownStock, exit_kinds, of_ticket, ref, shares_held, tally, unprotected_brackets  # noqa: F401
from .tickets import Ticket

NY = ZoneInfo("America/New_York")
MARKET_OPEN = time(9, 30)
# The note on an entry cancelled because today's open could not be read (counted in the day's report).
OPEN_UNKNOWN = "today's open could not be read"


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

    def once(self, kind: str) -> bool:
        """True the first time `kind` comes up in this run (for something said and logged, not sent)."""
        if kind in self.seen:
            return False
        self.seen.add(kind)
        return True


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
    # Today's tickets: id -> entry dollars, for the day's caps as IBKR sees them.
    todays: dict[str, float] = field(default_factory=dict)
    # A dry run's "would send" tickets this pass (id -> entry dollars): counted against the day's caps, so the
    # dry run previews what a real pass would send.
    would_send: dict[str, float] = field(default_factory=dict)

    @property
    def session(self) -> str:
        return self.clock.session

    @property
    def mode(self) -> str:
        return self.settings["mode"].upper()

    @property
    def cutoff(self) -> time:
        """No new entries from this time (desk time): the setting, or earlier on an early-close day."""
        return cal.entry_cutoff(self.session, hhmm(self.settings["times"]["no_new_entries_after"]),
                                self.settings.desk_timezone())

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
        # Once per kind of error and ticket: a second ticket failing the same way is still named.
        kind = f"{what.split(' ')[0]}:{error_kind(e)}" + (f":{ticket_id}" if ticket_id else "")
        self.alert(kind, f"ERROR {what}: {e}. The bridge keeps running.")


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
        {t.id: t.quantity * t.far for t in tickets},
    )
    by_id = {t.id: t for t in tickets}
    if send:
        settle_interrupted_sends(p)
    close_only = money_check(p)
    if kill or close_only:
        kill_switch(p, "kill switch" if kill else "close-only")
    send_new(p, tickets, kill, hold or close_only)
    if send:
        settle_earlier(p)
    for row in state.rows(p.session, watched=True):
        if row["status"] == "sending":
            continue
        try:
            watch(p, row, by_id.get(row["ticket_id"]))
        except Exception as e:  # noqa: BLE001  (one ticket's trouble must not stop the others)
            p.failed(f"watching {row['symbol']}", e, row["ticket_id"])
    log_ibkr_messages(p)
    if not p.report:
        p.say(f"{p.session}: nothing to do.")
    return p.report


# IBKR's "market data farm is OK" notices: logged, not printed.
QUIET_CODES = ("2104", "2106", "2107", "2108", "2119", "2158")


def log_ibkr_messages(p: Pass) -> None:
    """Every error or warning IBKR sent since the last pass, with its code, into the bridge's ledger."""
    for text in getattr(p.broker, "drain_errors", list)():
        if p.send:
            p.state.log("ibkr", text)
        if not any(f"IBKR {code} " in text for code in QUIET_CODES):
            p.say(text)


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


def money_check(p: Pass) -> str | None:
    """Why the bridge is close-only now (see guards.money_hold), alerted once. An error reading the account
    counts as close-only: no new risk without knowing what the account is worth."""
    try:
        reason = money_hold(p)
    except Exception as e:  # noqa: BLE001
        reason = f"could not read the account's value ({error_kind(e)}: {e})"
    if reason:
        p.say(f"Close-only: {reason}")
        p.alert("close-only", f"CLOSE-ONLY: {reason}. Nothing new is sent and unfilled entries are cancelled;"
                " open trades keep their stops and still close at the out-by time.")
    return reason


def kill_switch(p: Pass, why: str = "kill switch") -> None:
    """Cancels the unfilled entries of each open ticket, once per ticket, with one Telegram line for all."""
    done = []
    for row in p.state.rows(p.session, open_only=True):
        if row["killed"]:
            continue
        try:
            if p.send:
                p.broker.cancel(row["ticket_id"], entries_only=True)
                p.state.update(row["ticket_id"], killed=1)
                p.state.log("action", f"{why}: unfilled entries cancelled", row["ticket_id"])
            p.say(f"{why}: cancel unfilled entries for {row['symbol']}")
            done.append(row["symbol"])
        except Exception as e:  # noqa: BLE001
            p.failed(f"cancelling {row['symbol']}", e, row["ticket_id"])
    if done and p.send:
        p.notify(f"[{p.mode} IBKR] {why}: cancelled unfilled entries for {', '.join(done)}. Stops and"
                 " targets stay at IBKR.")


def send_new(p: Pass, tickets: list[Ticket], kill: bool, hold: str | None) -> None:
    times = p.settings["times"]
    if kill:
        p.say("Kill switch is on: no new orders.")
        return
    closed = cal.holiday(p.session)
    if closed:
        p.say(f"The market is closed today ({closed}): no new orders.")
        return
    if not cal.covered(p.session) and p.alert.once("calendar"):
        p.say(f"The bridge's market calendar does not cover {p.session[:4]}: treating today as a normal full day."
              " Add the year's holidays and early closes to ibkr_bridge/calendar.py.")
        p.alert("calendar", f"the bridge's market calendar does not cover {p.session[:4]}; update"
                " ibkr_bridge/calendar.py (holidays and early closes).")
    if not (p.clock.ny.time() >= hhmm(times["place_from_ny"]) and p.clock.desk.time() < p.cutoff):
        p.say(f"Outside the sending window ({times['place_from_ny']} NY to {p.cutoff:%H:%M} desk time).")
        return
    waiting = [t for t in tickets if not p.state.was_sent(t.id)]
    if not waiting:
        return
    if hold:
        p.say(f"New tickets are on hold: {hold}")
        return
    for t in waiting:
        if paused(p):
            return
        try:
            at_ibkr = AtIbkr.read(p.broker)  # read again for each ticket: the last one may have just gone out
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


def paused(p: Pass) -> bool:
    """Checked before each ticket: too many orders in the last hour, or too many big losses today."""
    for kind, check in (("pace", pace_hold), ("losses", losses_hold)):
        reason = check(p)
        if reason:
            p.say(f"New tickets are on hold: {reason}")
            p.alert(f"hold:{kind}", f"no new tickets: {reason}.")
            return True
    return False


def adopt(p: Pass, t: Ticket) -> None:
    """IBKR already has this ticket's orders or fills (live or finished), but the bridge's ledger does not
    (it was lost, or a crash came before it was written). Record it and manage it; never send it again."""
    if p.send:
        p.state.record_sent(t, p.account, p.settings["mode"], json.dumps(t.raw), note="found at IBKR, not sent again")
    p.act(f"{t.symbol}: its orders are already at IBKR; not sending it again, managing what is there", t.id)


def day_totals(p: Pass, at_ibkr: AtIbkr) -> tuple[int, float]:
    """Tickets and entry dollars sent today by this mode and account: the larger of the bridge's ledger and
    what IBKR shows, so a lost ledger cannot reset the day's caps. A dry run adds what it would have sent."""
    count, notional = p.state.day_totals(p.session, p.settings["mode"], p.account)
    b_count, b_notional = at_ibkr.day_totals(p.todays)
    return (max(count, b_count) + len(p.would_send), max(notional, b_notional) + sum(p.would_send.values()))


def open_today(p: Pass) -> int:
    """Today's tickets still open (orders live or shares held): each may yet become a day trade."""
    return sum(1 for r in p.state.rows(p.session, unfinished=True)
               if r["mode"] == p.settings["mode"] and r["account"] == p.account)


def room_of(values: dict[str, float], at_ibkr: AtIbkr) -> Room:
    working = sum(o.quantity * (o.limit or 0.0) for o in at_ibkr.orders if o.leg.startswith("e") and o.live)
    return Room(values.get("NetLiquidation"), values.get("AvailableFunds"), working)


def send_one(p: Pass, t: Ticket, at_ibkr: AtIbkr) -> None:
    values = p.broker.account_values(p.account)
    held = day_trade_hold(p, values.get("DayTradesRemaining"), open_today(p))
    if held:
        p.say(f"skip {t.symbol} ({t.id}): {held}")
        p.alert("day-trades", f"no new tickets: {held}.")
        return
    fit = fit_to_caps(t, p.settings, room_of(values, at_ibkr), half_size(p, values.get("NetLiquidation")))
    if fit.ticket is None:
        p.say(f"skip {t.symbol} ({t.id}): {fit.note}")
        return
    t = fit.ticket
    count, notional = day_totals(p, at_ibkr)
    problems = ticket_problems(
        t, p.settings, session=p.session, tickets_sent_today=count, notional_sent_today=notional,
        holdings=p.broker.holdings(p.account), order_symbols={o.symbol for o in at_ibkr.orders if o.live},
    )
    if problems:
        p.say(f"skip {t.symbol} ({t.id}): " + "; ".join(problems))
        return
    q = p.broker.quote(t.symbol)
    problems = quote_problems(p, t.symbol, q)
    if problems:
        p.say(f"skip {t.symbol} ({t.id}): " + "; ".join(problems))
        p.alert(f"quote:{t.id}", f"skipped {t.symbol} for now: " + "; ".join(problems))
        return
    late = past_the_range(p, t, q.price)
    if late:
        # For good: sending it later would only catch a pullback into a range the stock already left.
        if p.send:
            p.state.record_skipped(t, p.account, p.settings["mode"], late)
        p.say(f"skip {t.symbol} ({t.id}): {late}")
        return
    brackets = O.brackets_for(t)
    if not p.send:
        p.would_send[t.id] = t.quantity * t.far
        p.act("send " + O.describe(t, brackets) + (f"\n  ({fit.note})" if fit.note else ""), t.id)
        return
    p.broker.qualify(t.symbol)
    p.state.record_sending(t, p.account, p.settings["mode"], json.dumps(t.raw))
    legs = p.broker.place(t, brackets, p.account)
    p.state.log("sent", "; ".join(f"{leg.ref} {leg.status}" for leg in legs), t.id)
    rejected = [leg for leg in legs if leg.rejected]
    if rejected:
        reject(p, t, rejected)
        return
    p.state.update(t.id, status="sent", **({"note": fit.note} if fit.note else {}))
    p.act("send " + O.describe(t, brackets) + (f"\n  ({fit.note})" if fit.note else ""), t.id)


def reject(p: Pass, t: Ticket, rejected: list) -> None:
    """IBKR refused at least one leg: cancel whatever else of the ticket went in, so no entry is left without
    its stop, and say why."""
    why = "; ".join(f"{leg.ref.rpartition('|')[2]} {leg.status}" + (f": {leg.message}" if leg.message else "")
                    for leg in rejected)
    try:
        p.broker.cancel(t.id, entries_only=False)
    finally:
        p.state.update(t.id, status="rejected", note=f"IBKR rejected: {why}")
    p.act(f"{t.symbol}: IBKR REJECTED the order ({why}). Nothing else of this ticket is left at IBKR.", t.id)


def ticket_is_long(row, t: Ticket | None) -> bool:
    return t.long if t else json.loads(row["body"]).get("action") == "buy"


def out_by_of(p: Pass, row, t: Ticket | None) -> time:
    """The ticket's out-by time (desk time), never later than 15 minutes before an early close."""
    if t:
        written = t.out_by
    else:
        written = (json.loads(row["body"]).get("timeLimit") or {}).get("outBy")
    when = hhmm(written) if written else p.cutoff
    return cal.out_by(p.session, when, p.settings.desk_timezone())


def watch(p: Pass, row, t: Ticket | None) -> None:
    """One of today's tickets: note fills, cancel entries that are too late, get flat by the out-by time, and
    record the result. A finished ticket is still looked at, so a late fill is never missed."""
    tid, symbol = row["ticket_id"], row["symbol"]
    long = ticket_is_long(row, t)
    fills = p.broker.fills(tid)
    tl = tally(fills, long)
    orders = [o for o in of_ticket(p.broker.open_orders(), tid) if o.live]
    own = shares_held(fills)
    status = row["status"]
    if p.send and row["own_shares"] != own:
        p.state.update(tid, own_shares=own)

    if status in SETTLED:
        if own == 0 and not any(o.working for o in orders):
            return
        status = "working" if tl.entry_qty else "sent"
        if p.send:
            p.state.update(tid, status=status)
        p.act(f"{symbol}: a fill or a live order turned up after the ticket was finished; managing it again", tid)

    if status == "sent" and tl.entry_qty > 0:
        status = "working"
        if p.send:
            p.state.update(tid, status=status, entry_avg=tl.entry_avg)
        p.act(f"{symbol} entry filled: {tl.entry_qty:g} at {tl.entry_avg:.2f}", tid)

    if status != "flat" and unprotected_brackets(fills, orders):
        protect(p, row, unprotected_brackets(fills, orders))
        return
    now_desk = p.clock.desk.time()
    if now_desk >= out_by_of(p, row, t):
        out_by_close(p, row, tl, own)
        return
    if status == "flat" and own != 0 and not any(o.leg == "flat" for o in orders):
        close_again(p, row, own)
        return
    entries = [o for o in orders if o.leg.startswith("e")]
    reason = entry_too_late(p, t, tl, long) if entries else None
    if reason:
        if p.send:
            p.broker.cancel(tid, entries_only=True)
            p.state.update(tid, note=reason)
        p.act(f"{symbol} entry cancelled: {reason}", tid)
        return
    if own == 0 and not orders:
        finish(p, row, tl, exit_kinds(fills, long))


def protect(p: Pass, row, brackets: list[str]) -> None:
    """An entry filled but its stop is not live at IBKR (rejected, or cancelled outside the bridge): the
    position has no protection, so close the ticket now."""
    tid, symbol = row["ticket_id"], row["symbol"]
    what = f"{symbol}: the stop for bracket {', '.join(brackets)} is not live at IBKR"
    if not p.send:
        p.act(f"{what}; would close the ticket now", tid)
        return
    closing = close_ticket(p.broker, tid, symbol, p.account)
    if closing.status == "flat":
        return  # the stop or target had just filled: nothing was unprotected
    if closing.status == "refused":
        p.alert(f"refused:{tid}", f"{what}, and {closing.describe(symbol)}")
        return
    p.state.update(tid, status="flat", close_tries=(row["close_tries"] or 0) + 1, note="stop not live: closed early")
    p.act(f"WARNING {what}. Closing the ticket at once: {closing.describe(symbol)}", tid)
    p.alert(f"unprotected:{tid}", f"WARNING {what}. The bridge is closing it at once.")
    close_rejected(p, tid, symbol, closing)


def close_rejected(p: Pass, tid: str, symbol: str, closing) -> None:
    """IBKR rejected a close: alert once per ticket. The next pass sends it again."""
    if closing.rejected:
        p.alert(f"close-rejected:{tid}", closing.describe(symbol) + " The bridge tries again on its next pass.")


def close_again(p: Pass, row, own: float) -> None:
    """A ticket closed before its out-by time (a missing stop, /flatten) still holds shares, and no close is
    working at IBKR: IBKR rejected or cancelled it. Send it again now, not only at the out-by time."""
    tid, symbol = row["ticket_id"], row["symbol"]
    tries = (row["close_tries"] or 0) + 1
    what = f"{symbol}: the close was not filled and is no longer at IBKR ({own:+g} shares still held)"
    if not p.send:
        p.act(f"{what}; would send it again", tid)
        return
    closing = close_ticket(p.broker, tid, symbol, p.account)
    if closing.status == "refused":
        p.say(closing.describe(symbol))
        p.alert(f"refused:{tid}", f"{what}, and {closing.describe(symbol)}")
        return
    if closing.status == "flat":
        return  # it filled after all: the next pass finishes the ticket
    p.state.update(tid, close_tries=tries)
    text = f"{what}; sent again: {closing.describe(symbol)} (try {tries})"
    if tries <= 3:
        p.act(text, tid)
    else:
        p.say(text)
        p.state.log("action", text, tid)
    if tries >= 3:
        p.alert(f"not-flat:{tid}", f"WARNING: {symbol} is still not flat after {tries} closes. Check IBKR Mobile.")
    close_rejected(p, tid, symbol, closing)


def entry_too_late(p: Pass, t: Ticket | None, tl: Tally, long: bool) -> str | None:
    """Why an unfilled entry should be cancelled now, or None. At the cutoff every unfilled entry goes, even
    when the ticket's other bracket already filled."""
    if p.clock.desk.time() >= p.cutoff:
        return f"no fill by {p.cutoff:%H:%M}"
    if tl.entry_qty == 0 and t and p.clock.ny.time() > MARKET_OPEN:
        return open_problem(p, t, long)
    return None


def open_problem(p: Pass, t: Ticket, long: bool) -> str | None:
    """Fail closed on the open: an entry is cancelled when the stock opened past the far end of the range, or
    when today's open still cannot be read a few minutes after 9:30 (no market data): never traded blind. While
    the open is unknown, an entry whose stock already trades past the far end is cancelled at once (a gap past
    the range: left working, it would fill on a pullback, a trade the paper engine calls expired)."""
    opened = p.broker.session_open(t.symbol, p.session)
    if opened is None:
        grace = p.settings.open_grace()
        price = p.broker.quote(t.symbol).price
        if price is not None and ((price > t.far) if long else (price < t.far)):
            return f"{OPEN_UNKNOWN}, and {t.symbol} already trades at {price:.2f}, past the far end {t.far:.2f}"
        minutes_open = (p.clock.ny.hour * 60 + p.clock.ny.minute) - (MARKET_OPEN.hour * 60 + MARKET_OPEN.minute)
        if minutes_open < grace:
            return None
        p.alert("open-unknown", "could not read today's opening price from IBKR (market data?). Entries are"
                " cancelled rather than traded blind.")
        return f"{OPEN_UNKNOWN} by {grace} minutes after 9:30"
    if (opened > t.far) if long else (opened < t.far):
        return f"opened at {opened:.2f}, past the far end {t.far:.2f}"
    return None


def finish(p: Pass, row, tl: Tally, exits: str = "") -> None:
    """Nothing held and no order left at IBKR: the ticket is finished."""
    tid, symbol = row["ticket_id"], row["symbol"]
    if tl.entry_qty == 0:
        if p.send:
            p.state.update(tid, status="expired", note=row["note"] or "never filled")
        p.act(f"{symbol}: never filled, nothing left at IBKR", tid)
        return
    if p.send:
        p.state.update(tid, status="done", entry_avg=tl.entry_avg, exit_avg=tl.exit_avg, pnl=tl.pnl, exits=exits,
                       filled=tl.entry_qty)
        if p.settings["record_fills_in_desk"] and p.settings.path("desk_db"):
            record_in_desk(p.settings.path("desk_db"), row["alert_id"], tl.entry_avg, tl.exit_avg,
                           source=f"ibkr-{p.settings['mode']}")
    p.act(f"{symbol} closed: in {tl.entry_avg:.2f}, out {tl.exit_avg:.2f}, P&L ${tl.pnl:,.2f}", tid)


def out_by_close(p: Pass, row, tl: Tally, own: float) -> None:
    """At or after the out-by time: cancel what is left, wait for IBKR, and close exactly the ticket's own
    shares. Runs again on every pass until the ticket is flat, so a close that did not fill is sent again."""
    tid, symbol = row["ticket_id"], row["symbol"]
    if not p.send:
        p.act(f"{symbol} out-by time: cancel what is left" + (f", close {abs(own):g} shares" if own else ""), tid)
        return
    steps = p.settings["out_by_close"]["limit_through_pct"]
    tries = row["close_tries"] or 0
    closing = close_ticket(p.broker, tid, symbol, p.account, limit_through_pct=steps[tries] if tries < len(steps) else None)
    if closing.status == "flat":
        fills, long = p.broker.fills(tid), ticket_is_long(row, None)
        finish(p, row, tally(fills, long), exit_kinds(fills, long))
        return
    if closing.status == "refused":
        p.say(closing.describe(symbol))
        if f"refused:{tid}" not in p.alert.seen:  # once per ticket, not every pass
            p.state.log("mismatch", closing.describe(symbol), tid)
            p.state.update(tid, note="out-by close refused: the account holds a different amount")
        p.alert(f"refused:{tid}", closing.describe(symbol))
        return
    tries = (row["close_tries"] or 0) + 1
    p.state.update(tid, status="flat", close_tries=tries)
    p.act(f"{symbol} out-by time: orders cancelled, {closing.describe(symbol)}"
          + (f" (try {tries})" if tries > 1 else ""), tid)
    if tries >= 3:
        p.alert(f"not-flat:{tid}", f"WARNING: {symbol} is still not flat after {tries} closes. Check IBKR Mobile.")
    close_rejected(p, tid, symbol, closing)


def settle_earlier(p: Pass) -> None:
    """Tickets from earlier days that never finished (the bridge stopped, or a trade was held overnight)."""
    for row in p.state.earlier_unfinished(p.session):
        try:
            settle_one_earlier(p, row)
        except Exception as e:  # noqa: BLE001
            p.failed(f"checking {row['symbol']} from {row['session']}", e, row["ticket_id"])


def settle_one_earlier(p: Pass, row) -> None:
    tid, symbol = row["ticket_id"], row["symbol"]
    base = row["own_shares"]
    orders = [o for o in of_ticket(p.broker.open_orders(), tid) if o.live]
    held = p.broker.position(symbol, p.account)
    if base is None:
        if held == 0 and not orders:
            p.state.update(tid, status="done", note=f"from {row['session']}: found flat later, P&L unknown")
            p.act(f"{symbol} (ticket from {row['session']}): nothing held, marked finished", tid)
        else:
            p.alert(f"earlier:{tid}", f"{symbol}: a ticket from {row['session']} never finished, and the bridge cannot"
                    " tell how many shares are its own. Check IBKR and close it there.")
        return
    own = base + shares_held(p.broker.fills(tid))
    if own == 0 and not orders:
        p.state.update(tid, status="done", note=f"from {row['session']}: closed on a later day")
        p.act(f"{symbol} (ticket from {row['session']}): flat now, marked finished", tid)
        return
    if own != 0 and held == 0:
        # Its GTC exit legs may still be live with nothing to protect: a stray stop could open a short.
        if p.send and orders:
            p.broker.cancel(tid, entries_only=False)
        if p.send:
            p.state.update(tid, status="done", note=f"from {row['session']}: closed while the bridge was not watching")
        p.act(f"{symbol} (ticket from {row['session']}): the account holds none; left-over orders cancelled,"
              " marked finished", tid)
        return
    if not p.send:
        p.act(f"{symbol} (ticket from {row['session']}): still open, would close {abs(own):g}", tid)
        return
    if any(o.leg == "flat" for o in orders) and p.clock.ny.time() < MARKET_OPEN:
        return  # the close sent before the open waits for the open
    closing = close_ticket(p.broker, tid, symbol, p.account, base=base)
    if closing.status == "refused":
        if f"refused:{tid}" not in p.alert.seen:
            p.state.log("mismatch", closing.describe(symbol), tid)
        p.alert(f"refused:{tid}", f"(ticket from {row['session']}) {closing.describe(symbol)}")
        return
    if closing.status == "sent":
        p.state.update(tid, status="flat", close_tries=(row["close_tries"] or 0) + 1)
        p.act(f"{symbol} was held from {row['session']}: {closing.describe(symbol)}", tid)
        close_rejected(p, tid, symbol, closing)
