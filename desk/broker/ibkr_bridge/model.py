"""What the bridge knows about IBKR, in plain Python: fills, open orders, and the broker it talks to.

Every order the bridge sends carries an IBKR order reference `<ticket id>|<leg>`: e1, t1, s1 for the first
bracket's entry, target and stop, e2, t2, s2 for the second, and flat for a close. That reference is how the
bridge finds its own orders and fills again after a restart, even without its ledger.
"""

from __future__ import annotations

import re
from dataclasses import dataclass, field
from typing import Protocol

LEG = re.compile(r"^(?:[ets]\d+|flat)$")

# Order states in which an order can no longer fill. (PendingCancel is not one: a fill may still arrive.)
DONE = frozenset({"Cancelled", "ApiCancelled", "Inactive", "Filled"})


class UnknownStock(RuntimeError):
    """IBKR does not know the symbol. The ticket is skipped; nothing was sent."""


def ref(ticket_id: str, leg: str) -> str:
    """The IBKR order reference: the ticket id, a bar, and the leg (e1, t1, s1, e2, ..., flat)."""
    return f"{ticket_id}|{leg}"


def parse_ref(order_ref: str) -> tuple[str, str] | None:
    """(ticket id, leg) for one of the bridge's order references, None for any other order."""
    ticket_id, bar, leg = (order_ref or "").rpartition("|")
    return (ticket_id, leg) if bar and ticket_id and LEG.match(leg) else None


@dataclass(frozen=True)
class FillRow:
    ref: str
    action: str  # "BUY" | "SELL"
    shares: float
    price: float
    commission: float = 0.0
    symbol: str = ""

    @property
    def leg(self) -> str:
        parsed = parse_ref(self.ref)
        return parsed[1] if parsed else ""


@dataclass(frozen=True)
class OpenOrder:
    ref: str
    symbol: str
    action: str
    quantity: float
    status: str
    order_type: str = ""
    limit: float | None = None

    @property
    def ticket_id(self) -> str:
        parsed = parse_ref(self.ref)
        return parsed[0] if parsed else ""

    @property
    def leg(self) -> str:
        parsed = parse_ref(self.ref)
        return parsed[1] if parsed else ""

    @property
    def live(self) -> bool:
        """Still able to fill, even if a cancel is on its way."""
        return self.status not in DONE

    @property
    def working(self) -> bool:
        """Live, and nobody asked to cancel it."""
        return self.live and self.status != "PendingCancel"


# What a leg's status says right after it was placed.
REJECTED = frozenset({"Cancelled", "ApiCancelled", "Inactive"})
PROTECTING = frozenset({"Submitted", "PreSubmitted"})  # a stop leg that is live at IBKR
ON_ITS_WAY = frozenset({"PendingSubmit", "ApiPending"})  # not acknowledged yet: look again next pass


@dataclass(frozen=True)
class LegResult:
    """One order just placed: its reference, the status IBKR gave it, and IBKR's message if any."""

    ref: str
    status: str
    message: str = ""

    @property
    def rejected(self) -> bool:
        return self.status in REJECTED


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


def exit_kinds(fills: list[FillRow], long: bool) -> str:
    """How a trade got out, for the live unlock: "close" (out-by or flatten), "stop", "target", comma-joined."""
    names = {"f": "close", "s": "stop", "t": "target"}
    exit_side = "SELL" if long else "BUY"
    return ",".join(sorted({names[f.leg[0]] for f in fills if f.action == exit_side and f.leg[0] in names}))


def shares_held(fills: list[FillRow]) -> float:
    """What these fills leave the account holding, signed: + long, - short."""
    return sum(f.shares if f.action == "BUY" else -f.shares for f in fills)


def holds_enough(own: float, held: float) -> bool:
    """The account holds at least the ticket's own shares, on the same side (it may hold more)."""
    if own > 0:
        return held >= own
    if own < 0:
        return held <= own
    return True


class CancelNotConfirmed(RuntimeError):
    """IBKR did not confirm a cancel in time. Nothing is closed until it does, so a late fill cannot be
    sold twice."""


def unprotected_brackets(fills: list[FillRow], orders: list[OpenOrder]) -> list[str]:
    """Brackets whose entry filled and still hold shares, but whose stop is not live at IBKR. A stop that
    IBKR has not acknowledged yet is given until the next pass."""
    out = []
    for n in sorted({f.leg[1:] for f in fills if f.leg.startswith("e")}):
        legs = (f"e{n}", f"t{n}", f"s{n}")
        if not shares_held([f for f in fills if f.leg in legs]):
            continue
        stops = [o for o in orders if o.leg == f"s{n}"]
        if any(o.status in PROTECTING or o.status in ON_ITS_WAY for o in stops):
            continue
        out.append(n)
    return out


def of_ticket(items, ticket_id: str) -> list:
    """The fills or open orders that belong to one ticket."""
    return [x for x in items if (parse_ref(x.ref) or ("",))[0] == ticket_id]


@dataclass
class AtIbkr:
    """One look at IBKR: the bridge's open orders, its fills since midnight New York time, and the orders
    IBKR finished (filled, cancelled, expired or rejected), so a ticket whose entry was cancelled still
    counts as sent when the bridge's ledger is lost."""

    orders: list[OpenOrder]
    fills: list[FillRow]
    completed: list[OpenOrder] = field(default_factory=list)

    @classmethod
    def read(cls, broker: "Broker") -> "AtIbkr":
        completed = getattr(broker, "completed_orders", None)
        return cls(broker.open_orders(), broker.executions(), completed() if completed else [])

    def ticket_ids(self) -> set[str]:
        """Tickets with live orders or today's fills (not finished orders: those may be from other days)."""
        return {p[0] for x in [*self.orders, *self.fills] if (p := parse_ref(x.ref))}

    def knows(self, ticket_id: str) -> bool:
        """IBKR has orders or fills for this ticket, in any state: it was sent already, whatever the bridge's
        ledger says."""
        return bool(of_ticket(self.fills, ticket_id) or [o for o in of_ticket(self.orders, ticket_id) if o.live]
                    or of_ticket(self.completed, ticket_id))

    def day_totals(self, todays: dict[str, float] | None = None) -> tuple[int, float]:
        """Tickets sent today and their entry dollars, as IBKR sees them: entry fills plus live entry orders,
        plus any of today's tickets (`todays`: ticket id -> its entry dollars) that IBKR finished."""
        entries = {}
        for f in self.fills:
            if f.leg.startswith("e"):
                tid = parse_ref(f.ref)[0]
                entries[tid] = entries.get(tid, 0.0) + f.shares * f.price
        for o in self.orders:
            if o.leg.startswith("e") and o.live:
                entries[o.ticket_id] = entries.get(o.ticket_id, 0.0) + o.quantity * (o.limit or 0.0)
        for tid, dollars in (todays or {}).items():
            if of_ticket(self.completed, tid):
                entries[tid] = max(entries.get(tid, 0.0), dollars)
        return len(entries), sum(entries.values())


@dataclass(frozen=True)
class Quote:
    """A snapshot of one stock, as far as IBKR's market data gives it (None where it gives nothing)."""

    price: float | None = None
    prior_close: float | None = None
    halted: bool = False


class Broker(Protocol):
    def qualify(self, symbol: str) -> None: ...  # raises UnknownStock
    def place(self, t, brackets: list, account: str) -> list[LegResult]: ...
    def cancel(self, ticket_id: str, entries_only: bool) -> int: ...
    def fills(self, ticket_id: str) -> list[FillRow]: ...
    def executions(self) -> list[FillRow]: ...  # every bridge fill IBKR reports for today
    def open_orders(self) -> list[OpenOrder]: ...  # every open bridge order
    def completed_orders(self) -> list[OpenOrder]: ...  # bridge orders IBKR finished (filled, cancelled, ...)
    def position(self, symbol: str, account: str) -> float: ...
    def holdings(self, account: str) -> dict[str, float]: ...  # symbol -> shares, signed, non-zero only
    def session_open(self, symbol: str, session: str) -> float | None: ...
    def close(self, ticket_id: str, symbol: str, action: str, quantity: int, account: str,
              limit: float | None = None) -> LegResult: ...  # a market order, or a limit order at `limit`
    def net_liquidation(self, account: str) -> float | None: ...
    # NetLiquidation, AvailableFunds and DayTradesRemaining as IBKR reports them now (a tag IBKR has not sent
    # is left out). DayTradesRemaining is -1 when there is no limit.
    def account_values(self, account: str) -> dict[str, float]: ...
    def quote(self, symbol: str) -> Quote: ...
