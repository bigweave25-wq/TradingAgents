"""Closing one ticket's shares, and only those: at the out-by time, on /flatten, from the watchdog, and for a
trade left open from an earlier day.

The steps, in this order, so a late fill can never be sold twice and a refused close never strips the stops:
1. read the ticket's fills and check the account holds at least that many shares on the same side. If it
   does not, refuse (and say so) before touching anything: the stop and target stay at IBKR;
2. cancel every order the ticket still has at IBKR, and wait until IBKR confirms each cancel;
3. read the ticket's fills again and work out the shares it holds now;
4. send one close for exactly those shares. If the account changed during the cancel (not through the
   ticket's own fills), close only the shares both agree on, never more than the account holds.
"""

from __future__ import annotations

from dataclasses import dataclass

from .model import holds_enough, shares_held
from .orders import tick


@dataclass(frozen=True)
class Closing:
    status: str  # "flat": nothing held | "sent": a close went out | "refused": the account disagrees
    own: float  # the ticket's own shares, signed (+ long, - short)
    held: float = 0.0  # what the account holds in the symbol, signed
    order: str = ""
    # "sent" for fewer shares than the ticket's own: the account held less when the close went out.
    partial: bool = False
    # "refused" after the cancel: the stop and target are already gone.
    unprotected: bool = False
    # IBKR's message when it rejected the close.
    rejected: str = ""

    def describe(self, symbol: str) -> str:
        if self.status == "flat":
            return f"{symbol}: nothing held"
        if self.status == "sent":
            if self.rejected:
                return f"{symbol}: IBKR REJECTED the close ({self.order}): {self.rejected}. Check IBKR."
            if self.partial:
                return (f"{symbol}: closing {self.order}. The account held only {self.held:+g} of the ticket's"
                        f" {self.own:+g} shares. Check IBKR.")
            return f"{symbol}: closing {self.order}"
        kept = (" Its stop and target were already cancelled: close it in IBKR now." if self.unprotected
                else " Its stop and target are still at IBKR. Check IBKR and close it there.")
        return (f"{symbol}: NOT closed: the ticket's own fills say {self.own:+g} shares, but the account holds"
                f" {self.held:+g}.{kept}")


def close_ticket(broker, ticket_id: str, symbol: str, account: str, *, base: float = 0.0,
                 limit_through_pct: float | None = None) -> Closing:
    """`base`: shares the ticket held at the end of an earlier day (0 for today's tickets), since IBKR
    only reports today's fills. `limit_through_pct`: close with a limit that far through the last price
    (a marketable limit); None, or no price from IBKR, closes at market."""
    own = base + shares_held(broker.fills(ticket_id))
    held = broker.position(symbol, account)
    if not holds_enough(own, held):
        return Closing("refused", own, held)  # nothing cancelled: the stop and target stay
    broker.cancel(ticket_id, entries_only=False)  # waits for IBKR; raises CancelNotConfirmed
    own = base + shares_held(broker.fills(ticket_id))
    if own == 0:
        return Closing("flat", 0.0)
    held = broker.position(symbol, account)
    size = own
    if not holds_enough(own, held):
        # Not the ticket's own fills (those are in `own`): the account changed while cancelling.
        size = held if held * own > 0 else 0.0
        if not size:
            return Closing("refused", own, held, unprotected=True)
    action = "SELL" if size > 0 else "BUY"
    quantity = int(round(abs(size)))
    limit = marketable_limit(broker, symbol, action, limit_through_pct)
    answer = broker.close(ticket_id, symbol, action, quantity, account, limit=limit)
    rejected = (answer.message or answer.status) if getattr(answer, "rejected", False) else ""
    order = f"{action} {quantity}" + (f" limit {limit:.2f}" if limit else " at market")
    return Closing("sent", own, held, order, partial=size != own, rejected=rejected)


def marketable_limit(broker, symbol: str, action: str, through_pct: float | None) -> float | None:
    if through_pct is None:
        return None
    price = broker.quote(symbol).price
    if not price:
        return None
    step = through_pct / 100
    return tick(price * (1 - step) if action == "SELL" else price * (1 + step))
