"""Turns one desk ticket into broker orders, without talking to any broker.

The entry is a stop-limit, the same order desk/src/exec/ticket.ts (copyTicket) tells you to place by hand:
the stop is the near end of the entry range and the limit the far end, so it fills at the open when the
stock opens inside the range, when price reaches the range if it opens short of it, and not above the far
end. Each half of the position gets its own bracket (entry, target, stop), so target 1 can take half off
while the stop keeps guarding the other half. The stop and targets live at the broker, not in this program:
if this computer goes to sleep, the position is still protected.

Time in force: the entry is DAY (it never carries over to tomorrow). The stop and target are GTC, so if the
bridge dies before the out-by close, the shares held overnight keep their stop; the next morning's startup
closes them. Not built and not verified: a broker-side time exit (an IBKR TimeCondition or a goodAfterTime
market order in the bracket) that would close at the out-by time without the bridge running. Until that is
tested on paper, the out-by close needs the bridge (or the 15:50 ET watchdog) running.
"""

from __future__ import annotations

from dataclasses import dataclass

from .tickets import Ticket


# How long each kind of leg lives at IBKR (see the module notes).
TIME_IN_FORCE = {"entry": "DAY", "target": "GTC", "stop": "GTC", "close": "DAY"}


@dataclass(frozen=True)
class Leg:
    role: str  # "entry" | "target" | "stop"
    action: str  # "BUY" | "SELL"
    order_type: str  # "STP LMT" | "LMT" | "STP"
    quantity: int
    limit: float | None = None
    stop: float | None = None


@dataclass(frozen=True)
class Bracket:
    entry: Leg
    target: Leg
    stop: Leg

    @property
    def legs(self) -> tuple[Leg, Leg, Leg]:
        return (self.entry, self.target, self.stop)


def tick(price: float) -> float:
    """US stocks over $1 trade in whole cents; IBKR rejects sub-penny prices."""
    return round(price + 0.0, 2)


# Plan fields the bracket reproduces exactly. Anything else (an open-anchored entry, a trailing or time exit,
# half size on a gap) the paper engine plays differently, so the bridge skips the ticket rather than trade a
# different plan from the one being graded.
SUPPORTED_PLAN = {"anchor": {"range"}, "exit": {"targets"}}


def unsupported_plan(t: Ticket) -> str | None:
    for key, value in t.plan.items():
        if key == "breakEvenR":
            continue  # multi-day holds only; a day trade never acts on it
        allowed = SUPPORTED_PLAN.get(key)
        if allowed is None or value not in allowed:
            return f"plan {key}={value!r} is not something a broker bracket can do yet"
    return None


def brackets_for(t: Ticket) -> list[Bracket]:
    if t.quantity < 1:
        return []
    open_side = "BUY" if t.long else "SELL"
    close_side = "SELL" if t.long else "BUY"
    halves = [tg for tg in t.targets if tg.quantity > 0]
    out = []
    for tg in halves:
        out.append(
            Bracket(
                entry=Leg("entry", open_side, "STP LMT", tg.quantity, limit=tick(t.far), stop=tick(t.near)),
                target=Leg("target", close_side, "LMT", tg.quantity, limit=tick(tg.price)),
                stop=Leg("stop", close_side, "STP", tg.quantity, stop=tick(t.stop)),
            )
        )
    return out


def rounding_problem(t: Ticket) -> str | None:
    """The prices after rounding to whole cents must still be in order: for a long, stop < trigger <= limit <
    every target (mirrored for a short). Rounding can put the stop on the trigger (100.004 and 99.996 both
    round to 100.00), and then the stop would fire with the entry."""
    stop, near, far = tick(t.stop), tick(t.near), tick(t.far)
    targets = [tick(tg.price) for tg in t.targets if tg.quantity > 0]
    if t.long:
        ok = stop < near <= far and all(far < x for x in targets)
    else:
        ok = stop > near >= far and all(far > x for x in targets)
    return None if ok else "after rounding to whole cents the stop, entry and targets are no longer in order"


def describe(t: Ticket, brackets: list[Bracket]) -> str:
    verb = "BUY" if t.long else "SELL SHORT"
    lines = [f"{t.symbol}: {verb} {t.quantity} (ticket {t.id}, out by {t.out_by})"]
    for i, b in enumerate(brackets, 1):
        lines.append(
            f"  bracket {i}: {b.entry.action} {b.entry.quantity} stop-limit {b.entry.stop:.2f}/{b.entry.limit:.2f}"
            f" -> target {b.target.limit:.2f}, stop {b.stop.stop:.2f}"
        )
    return "\n".join(lines)
