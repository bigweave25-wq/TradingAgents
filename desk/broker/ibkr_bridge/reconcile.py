"""At startup, before anything is sent: does IBKR agree with the bridge's ledger?

- Orders or fills at IBKR under one of today's tickets that the ledger does not know (a lost or older
  broker.db): the ticket is recorded and managed, never sent again.
- Orders or fills at IBKR under a ticket that is neither in the ledger nor today's: a mismatch.
- A ticket the bridge still holds shares for, when the account holds fewer (or the other side): a mismatch.

On any mismatch the bridge sends no new tickets that day, keeps managing what it already sent, and says why.
"""

from __future__ import annotations

import json
from dataclasses import dataclass, field

from .model import AtIbkr, holds_enough, of_ticket, shares_held


@dataclass
class Findings:
    notes: list[str] = field(default_factory=list)
    mismatches: list[str] = field(default_factory=list)


def reconcile(broker, state, settings, account: str, session: str, tickets, *, send: bool) -> Findings:
    out = Findings()
    at_ibkr = AtIbkr.read(broker)
    known = {r["ticket_id"] for r in state.rows()}
    todays = {t.id: t for t in tickets}
    for tid in sorted(at_ibkr.ticket_ids() - known):
        t = todays.get(tid)
        if t is None:
            out.mismatches.append(f"IBKR has orders or fills under {tid}, which the bridge's ledger does not know")
            continue
        if send:
            state.record_sent(t, account, settings["mode"], json.dumps(t.raw), note="found at IBKR at startup")
        out.notes.append(f"{t.symbol}: its orders were already at IBKR; managing them, not sending again")
    for row in state.rows(session, unfinished=True):
        own = shares_held(of_ticket(at_ibkr.fills, row["ticket_id"]))
        held = broker.position(row["symbol"], account)
        if not holds_enough(own, held):
            out.mismatches.append(
                f"{row['symbol']}: the ticket's own fills say {own:+g} shares, the account holds {held:+g}"
            )
    for row in state.earlier_unfinished(session):
        held = broker.position(row["symbol"], account)
        if row["own_shares"] is None:
            if held:
                out.mismatches.append(f"{row['symbol']}: a ticket from {row['session']} never finished, and the"
                                      " bridge cannot tell how many of the shares held are its own")
            continue
        own = row["own_shares"] + shares_held(of_ticket(at_ibkr.fills, row["ticket_id"]))
        if own and held and not holds_enough(own, held):
            out.mismatches.append(f"{row['symbol']}: a ticket from {row['session']} should hold {own:+g} shares,"
                                  f" the account holds {held:+g}")
    return out
