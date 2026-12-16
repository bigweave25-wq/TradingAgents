"""Closing one ticket's shares, and only those: at the out-by time, on /flatten, from the watchdog, and for a
trade left open from an earlier day.

The steps, in this order, so a late fill can never be sold twice:
1. cancel every order the ticket still has at IBKR, and wait until IBKR confirms each cancel;
2. read the ticket's fills again and work out the shares it holds now;
3. check the account holds at least that many on the same side, and refuse (and say so) if it does not;
4. send one close for exactly those shares.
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

    def describe(self, symbol: str) -> str:
        if self.status == "flat":
            return f"{symbol}: nothing held"
        if self.status == "sent":
            return f"{symbol}: closing {self.order}"
        return (f"{symbol}: NOT closed: the ticket's own fills say {self.own:+g} shares, but the account holds"
                f" {self.held:+g}. Check IBKR and close it there.")


def close_ticket(broker, ticket_id: str, symbol: str, account: str, *, base: float = 0.0,
                 limit_through_pct: float | None = None) -> Closing:
    """`base`: shares the ticket held at the end of an earlier day (0 for today's tickets), since IBKR
    only reports today's fills. `limit_through_pct`: close with a limit that far through the last price
    (a marketable limit); None, or no price from IBKR, closes at market."""
    broker.cancel(ticket_id, entries_only=False)  # waits for IBKR; raises CancelNotConfirmed
    own = base + shares_held(broker.fills(ticket_id))
    if own == 0:
        return Closing("flat", 0.0)
    held = broker.position(symbol, account)
    if not holds_enough(own, held):
        return Closing("refused", own, held)
    action = "SELL" if own > 0 else "BUY"
    quantity = int(round(abs(own)))
    limit = marketable_limit(broker, symbol, action, limit_through_pct)
    broker.close(ticket_id, symbol, action, quantity, account, limit=limit)
    return Closing("sent", own, held, f"{action} {quantity}" + (f" limit {limit:.2f}" if limit else " at market"))


def marketable_limit(broker, symbol: str, action: str, through_pct: float | None) -> float | None:
    if through_pct is None:
        return None
    price = broker.quote(symbol).price
    if not price:
        return None
    step = through_pct / 100
    return tick(price * (1 - step) if action == "SELL" else price * (1 + step))
