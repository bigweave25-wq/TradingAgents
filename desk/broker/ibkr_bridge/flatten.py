"""Flatten by hand (`python -m ibkr_bridge flatten --send`, or /flatten in Telegram): cancel every order the
bridge sent today and close the shares it holds for each ticket. Never touches other positions."""

from __future__ import annotations

import json

from .model import tally

FINAL = ("done", "expired", "cancelled", "skipped")


def flatten_session(broker, state, settings, account, session, *, send, notify, why) -> int:
    n = 0
    for row in state.rows(session):
        if row["status"] in FINAL:
            continue
        n += 1
        print(f"flatten {row['symbol']} ({row['ticket_id']})")
        if not send:
            continue
        broker.cancel(row["ticket_id"], entries_only=False)
        held = broker.position(row["symbol"], account)
        long = json.loads(row["body"]).get("action") == "buy"
        net = tally(broker.fills(row["ticket_id"]), long).net
        # Only this ticket's shares, and never more than the account holds on that side.
        qty = int(min(abs(net), abs(held))) if held and (held > 0) == long else 0
        if qty:
            broker.close(row["ticket_id"], row["symbol"], "SELL" if long else "BUY", qty, account)
        state.update(row["ticket_id"], status="flat", note=f"flattened {why}")
        notify(f"[{settings['mode'].upper()} IBKR] flattened {row['symbol']} {why}")
    return n
