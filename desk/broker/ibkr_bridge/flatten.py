"""Flatten by hand (`python -m ibkr_bridge flatten --send`, or /flatten in Telegram): cancel every order the
bridge sent and close the shares each ticket holds, and only those. Never touches other positions.

By default today's tickets; with --all-sessions also tickets from earlier days that never finished.
"""

from __future__ import annotations

from .close import close_ticket
from .state import UNFINISHED


def flatten_session(broker, state, settings, account, session, *, send, notify, why, all_sessions=False) -> int:
    mode = settings["mode"].upper()
    rows = [r for r in state.rows(None if all_sessions else session) if r["status"] in UNFINISHED]
    for row in rows:
        tid, symbol = row["ticket_id"], row["symbol"]
        print(f"flatten {symbol} ({tid}, {row['session']})")
        if not send:
            continue
        base = (row["own_shares"] or 0.0) if row["session"] < session else 0.0
        if row["session"] < session and row["own_shares"] is None:
            print(f"  {symbol}: the bridge cannot tell how many shares are this ticket's; close it in IBKR")
            continue
        closing = close_ticket(broker, tid, symbol, account, base=base)
        print(f"  {closing.describe(symbol)}")
        if closing.status == "refused":
            state.log("mismatch", closing.describe(symbol), tid)
            notify(f"[{mode} IBKR] flatten {why}: {closing.describe(symbol)}")
            continue
        state.update(tid, status="flat", note=f"flattened {why}")
        notify(f"[{mode} IBKR] flattened {symbol} {why}: {closing.describe(symbol)}")
    return len(rows)
