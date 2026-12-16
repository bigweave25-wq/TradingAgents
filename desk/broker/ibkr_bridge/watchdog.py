"""The out-by watchdog: `python -m ibkr_bridge watchdog --send`, run by its own systemd timer at 15:50 ET
(and 12:50 ET, which only acts on a 1 PM early-close day; see when_to_act).

It does not trust the bridge to be alive. It connects on its own client id and looks at IBKR directly:
the bridge's open orders (IBKR shows those to every client), the account's positions, and today's bridge
tickets, from IBKR's order references and from the bridge's ledger (IBKR shows a client the fills of
other clients only when it is the gateway's Master API client, so the ledger tells it which stocks the
bridge traded today). If any of those stocks is still held, or a bridge order is still live:
- it sends a Telegram warning naming each ticket;
- with `"watchdog": {"flatten": true}` (the default) and --send, it gets the ticket's own shares closed.
  IBKR lets only the client id that placed an order cancel it, so: when the bridge is still running, the
  watchdog leaves a FLATTEN file that the bridge acts on within a minute; when the bridge is not running,
  the watchdog takes the bridge's lock and client id and closes each ticket itself (check the account holds
  the ticket's shares, cancel, wait, close exactly the shares the ticket's own fills hold, never other
  shares in the same stock). A trade held from an earlier day is closed from the share count in the
  bridge's ledger; when the ledger has none, the watchdog only warns and leaves its stop alone.
"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime

from . import calendar as cal
from .close import close_ticket
from .lock import AlreadyRunning, single_bridge
from .model import AtIbkr, of_ticket, parse_ref, shares_held

FLATTEN_FILE = "FLATTEN"


@dataclass(frozen=True)
class StillOpen:
    ticket_id: str
    symbol: str
    shares: float  # the ticket's own shares from the fills this client can see, signed
    held: float  # what the account holds in the symbol, signed
    orders: int  # live orders under the ticket's reference

    def describe(self) -> str:
        return (f"{self.symbol}: the account holds {self.held:+g} shares, {self.orders} live bridge order(s)"
                f" (ticket {self.ticket_id})")


def still_open(at_ibkr: AtIbkr, holdings: dict[str, float], today: dict[str, str]) -> list[StillOpen]:
    """Today's bridge tickets whose stock is still held, or that still have a live order. `today` maps the
    ledger's ticket ids for today to their symbols."""
    symbols = dict(today)
    for x in [*at_ibkr.orders, *at_ibkr.fills]:
        parsed = parse_ref(x.ref)
        if parsed and x.symbol:
            symbols.setdefault(parsed[0], x.symbol)
    out = []
    for tid, symbol in sorted(symbols.items()):
        orders = [o for o in of_ticket(at_ibkr.orders, tid) if o.live]
        held = holdings.get(symbol, 0.0)
        if held or orders:
            out.append(StillOpen(tid, symbol, shares_held(of_ticket(at_ibkr.fills, tid)), held, len(orders)))
    return out


def when_to_act(session: str, now: datetime | None) -> tuple[bool, bool, str]:
    """(look, may_close, why) for the watchdog at `now`. The timer starts it at 12:50 and 15:50 ET each
    weekday: it acts from 10 minutes before the close (5 minutes after the out-by time), so at 12:50 on a
    1 PM early-close day and at 15:50 on a normal day; earlier it does nothing. Once the market is closed,
    or on a holiday, it only warns: a close order would wait for the next open anyway. `now` None: always
    act (a test, or a caller that has already decided)."""
    if now is None:
        return True, True, ""
    from_ny = cal.watchdog_from(session)
    if from_ny is None:
        return True, False, f"the market is closed today ({cal.holiday(session)}): warning only"
    ny = now.astimezone(cal.NY).time()
    if ny < from_ny:
        return False, False, f"not yet: on {session} the watchdog acts from {from_ny:%H:%M} ET"
    if ny >= cal.close_ny(session):
        return True, False, "the market has closed: warning only; the bridge closes it at the next open"
    return True, True, ""


def run_watchdog(settings, state, session, account_of, connect, notify, *, send: bool,
                 now: datetime | None = None) -> int:
    """`connect(client_id, readonly)` returns a broker; `account_of(broker)` the checked account."""
    look, may_close, why = when_to_act(session, now)
    if not look:
        print(f"Watchdog: {why}.")
        return 0
    mode = settings["mode"].upper()
    ids = settings.client_ids()
    today = {r["ticket_id"]: r["symbol"] for r in state.rows(session) if r["status"] != "skipped"}
    reader = connect(ids["watchdog"], True)
    try:
        open_now = still_open(AtIbkr.read(reader), reader.holdings(account_of(reader)), today)
    finally:
        reader.close_connection()
    if not open_now:
        print("Watchdog: every bridge ticket is flat with no live orders.")
        return 0
    lines = "\n- ".join(x.describe() for x in open_now)
    print(f"Watchdog: still open:\n- {lines}" + (f"\n({why})" if why else ""))
    notify(f"[{mode} IBKR] WATCHDOG: still open after the out-by time:\n- {lines}" + (f"\n({why})" if why else ""))
    if not (send and settings["watchdog"]["flatten"] and may_close):
        return 0
    try:
        lock = single_bridge(settings.path("state_db").with_suffix(".lock"))
    except AlreadyRunning:
        ask_bridge_to_flatten(settings)
        notify(f"[{mode} IBKR] WATCHDOG: the bridge is still running; asked it to close everything now.")
        return 0
    try:
        close_all(settings, state, session, open_now, connect(ids["run"], False), account_of, notify)
    finally:
        lock.close()
    return 0


def ask_bridge_to_flatten(settings, *, all_sessions: bool = False) -> None:
    """The running bridge sees this file on its next pass and flattens (see runner.Day.flatten_request).
    The file says which tickets: "today", or "all" for earlier days' too."""
    (settings.root / FLATTEN_FILE).write_text("all\n" if all_sessions else "today\n")


def share_base(state, session: str, ticket_id: str) -> float | None:
    """The shares a ticket held before today (0 for today's tickets), or None when the bridge's ledger cannot
    tell: an earlier day's row without a share count, or a ticket the ledger does not know (IBKR only shows
    today's fills, so the watchdog cannot work out that ticket's own shares)."""
    row = state.row(ticket_id)
    if row is None:
        return None
    if row["session"] >= session:
        return 0.0
    return row["own_shares"]


def close_all(settings, state, session: str, open_now: list[StillOpen], broker, account_of, notify) -> None:
    """The bridge is not running: close each ticket on the bridge's own client id (only it may cancel the
    bridge's orders), and mark the bridge's ledger so its next start knows. One ticket's error never stops
    the others."""
    mode = settings["mode"].upper()
    try:
        account = account_of(broker)
        for x in open_now:
            try:
                close_one(state, session, x, broker, account, notify, mode)
            except Exception as e:  # noqa: BLE001  (one ticket's trouble must not stop the others)
                print(f"  {x.symbol}: ERROR {type(e).__name__}: {e}")
                notify(f"[{mode} IBKR] WATCHDOG: could not close {x.symbol} ({e}). Its stop and target may be"
                       " partly cancelled. Check IBKR now.")
    finally:
        broker.close_connection()


def close_one(state, session: str, x: StillOpen, broker, account: str, notify, mode: str) -> None:
    base = share_base(state, session, x.ticket_id)
    if base is None and state.row(x.ticket_id) is None:
        # Entries are DAY orders: an entry filled today makes it one of today's tickets.
        if any(f.leg.startswith("e") for f in broker.fills(x.ticket_id)):
            base = 0.0
    if base is None:
        said = (f"{x.symbol}: ticket {x.ticket_id} is not one of today's, and the bridge cannot tell how many"
                " shares are its own, so the watchdog left it and its stop alone. Check IBKR.")
        print(f"  {said}")
        notify(f"[{mode} IBKR] WATCHDOG: {said}")
        return
    closing = close_ticket(broker, x.ticket_id, x.symbol, account, base=base)
    said = closing.describe(x.symbol)
    if closing.status == "flat" and x.held:
        said = (f"{x.symbol}: the bridge's own fills hold none of the {x.held:+g} shares in the account,"
                " so the watchdog did not close them. Check IBKR.")
    print(f"  {said}")
    notify(f"[{mode} IBKR] WATCHDOG: {said}")
    if closing.status == "refused":
        state.log("mismatch", closing.describe(x.symbol), x.ticket_id)
    elif closing.status == "sent" and state.row(x.ticket_id) is not None:
        state.update(x.ticket_id, status="flat", note="closed by the watchdog")
