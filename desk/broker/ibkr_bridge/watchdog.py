"""The out-by watchdog: `python -m ibkr_bridge watchdog --send`, run by its own systemd timer at 15:50 ET.

It does not trust the bridge to be alive. It connects on its own client id, reads IBKR directly (today's
fills and open orders under the bridge's order references), and if anything is still open:
- it sends a Telegram warning naming each ticket;
- with `"watchdog": {"flatten": true}` (the default) and --send, it gets the shares closed. IBKR lets only
  the client id that placed an order cancel it, so: when the bridge is still running, the watchdog leaves a
  FLATTEN file that the bridge acts on within a minute; when the bridge is not running, the watchdog takes
  the bridge's lock and client id and closes each ticket itself (cancel, wait, close the ticket's own shares).
"""

from __future__ import annotations

from dataclasses import dataclass

from .close import close_ticket
from .lock import AlreadyRunning, single_bridge
from .model import AtIbkr, of_ticket, shares_held

FLATTEN_FILE = "FLATTEN"


@dataclass(frozen=True)
class StillOpen:
    ticket_id: str
    symbol: str
    shares: float  # the ticket's own shares, signed
    orders: int  # live orders under its reference

    def describe(self) -> str:
        held = f"{self.shares:+g} shares" if self.shares else "no shares"
        return f"{self.symbol}: {held}, {self.orders} live order(s) (ticket {self.ticket_id})"


def still_open(at_ibkr: AtIbkr) -> list[StillOpen]:
    """Today's bridge tickets that hold shares or have a live order at IBKR."""
    out = []
    for tid in sorted(at_ibkr.ticket_ids()):
        fills = of_ticket(at_ibkr.fills, tid)
        orders = [o for o in of_ticket(at_ibkr.orders, tid) if o.live]
        shares = shares_held(fills)
        if shares or orders:
            symbol = next((x.symbol for x in [*fills, *orders] if x.symbol), "?")
            out.append(StillOpen(tid, symbol, shares, len(orders)))
    return out


def run_watchdog(settings, state, account_of, connect, notify, *, send: bool) -> int:
    """`connect(client_id, readonly)` returns a broker; `account_of(broker)` the checked account."""
    mode = settings["mode"].upper()
    ids = settings.client_ids()
    reader = connect(ids["watchdog"], True)
    try:
        open_now = still_open(AtIbkr.read(reader))
    finally:
        reader.close_connection()
    if not open_now:
        print("Watchdog: every bridge ticket is flat with no live orders.")
        return 0
    lines = "\n- ".join(x.describe() for x in open_now)
    print(f"Watchdog: still open:\n- {lines}")
    notify(f"[{mode} IBKR] WATCHDOG: still open after the out-by time:\n- {lines}")
    if not (send and settings["watchdog"]["flatten"]):
        return 0
    try:
        lock = single_bridge(settings.path("state_db").with_suffix(".lock"))
    except AlreadyRunning:
        ask_bridge_to_flatten(settings)
        notify(f"[{mode} IBKR] WATCHDOG: the bridge is still running; asked it to close everything now.")
        return 0
    try:
        close_all(settings, state, open_now, connect(ids["run"], False), account_of, notify)
    finally:
        lock.close()
    return 0


def ask_bridge_to_flatten(settings) -> None:
    """The running bridge sees this file on its next pass and flattens (see runner.Day.flatten_request)."""
    (settings.root / FLATTEN_FILE).touch()


def close_all(settings, state, open_now: list[StillOpen], broker, account_of, notify) -> None:
    """The bridge is not running: close each ticket on the bridge's own client id (only it may cancel the
    bridge's orders), and mark the bridge's ledger so its next start knows."""
    mode = settings["mode"].upper()
    try:
        account = account_of(broker)
        for x in open_now:
            closing = close_ticket(broker, x.ticket_id, x.symbol, account)
            print(f"  {closing.describe(x.symbol)}")
            notify(f"[{mode} IBKR] WATCHDOG: {closing.describe(x.symbol)}")
            if closing.status == "refused":
                state.log("mismatch", closing.describe(x.symbol), x.ticket_id)
            elif state.row(x.ticket_id) is not None:
                state.update(x.ticket_id, status="flat", note="closed by the watchdog")
    finally:
        broker.close_connection()
