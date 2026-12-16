"""The desk's order tickets, read as the desk wrote them (desk/src/exec/ticket.ts).

The desk keeps every ticket in its ledger (desk/data/desk.db, table `tickets`, column `body`, the ticket as
JSON). This module reads them from there, or from a JSON file holding a list of tickets, so a ticket made
anywhere else (by hand, by another scanner) goes through the same checks.
"""

from __future__ import annotations

import json
import sqlite3
from dataclasses import dataclass
from pathlib import Path


class TicketError(ValueError):
    """A ticket the bridge cannot read. It is skipped, never guessed at."""


@dataclass(frozen=True)
class Target:
    price: float
    quantity: int


@dataclass(frozen=True)
class Ticket:
    id: str
    alert_id: str
    proposal_id: str
    symbol: str
    side: str  # "long" | "short"
    action: str  # "buy" | "sell_short"
    quantity: int
    entry_low: float
    entry_high: float
    stop: float
    targets: tuple[Target, ...]
    after: str
    session: str | None
    out_by: str  # "HH:MM" wall clock in the desk's time zone
    plan: dict
    raw: dict

    @property
    def long(self) -> bool:
        return self.action == "buy"

    @property
    def near(self) -> float:
        """The entry price that triggers the order: the low of the range for a long, the high for a short."""
        return self.entry_low if self.long else self.entry_high

    @property
    def far(self) -> float:
        """The worst price the entry may fill at."""
        return self.entry_high if self.long else self.entry_low

    @property
    def bucket(self) -> str:
        return bucket_of(self.proposal_id)


def bucket_of(proposal_id: str) -> str:
    """Same rule as desk/src/core/buckets.ts: the bucket is read from the recipe id."""
    recipe = ":".join(proposal_id.split(":")[2:]) or proposal_id
    if recipe.startswith("moonshot@"):
        return "moonshot"
    if recipe.endswith("~crypto"):
        return "crypto"
    if recipe.endswith("~futures"):
        return "futures"
    if recipe.endswith("~intraday"):
        return "intraday"
    return "core"


def _num(d: dict, key: str) -> float:
    v = d.get(key)
    if not isinstance(v, (int, float)) or isinstance(v, bool) or v != v or v <= 0:
        raise TicketError(f"{key} is not a positive number: {v!r}")
    return float(v)


def parse_ticket(body: dict) -> Ticket:
    try:
        symbol = str(body["symbol"]).upper()
        if not symbol.replace(".", "").isalpha() or len(symbol) > 6:
            raise TicketError(f"symbol {symbol!r} is not a plain US stock symbol")
        action = body["action"]
        if action not in ("buy", "sell_short"):
            raise TicketError(f"action {action!r} is not buy or sell_short")
        side = body["side"]
        if (side == "long") != (action == "buy"):
            raise TicketError(f"side {side!r} does not match action {action!r}")
        qty = body["quantity"]
        if not isinstance(qty, int) or isinstance(qty, bool) or qty < 0:
            raise TicketError(f"quantity {qty!r} is not a whole number of shares")
        entry = body["entry"]
        low, high = _num(entry, "low"), _num(entry, "high")
        if low > high:
            raise TicketError("entry low is above entry high")
        stop = float(body["stop"])
        targets = tuple(Target(_num(t, "price"), int(t["quantity"])) for t in body["targets"])
        if not targets or sum(t.quantity for t in targets) != qty:
            raise TicketError("target quantities do not add up to the ticket's quantity")
        tl = body["timeLimit"]
        ticket = Ticket(
            id=str(body["id"]),
            alert_id=str(body["alertId"]),
            proposal_id=str(body["proposalId"]),
            symbol=symbol,
            side=side,
            action=action,
            quantity=qty,
            entry_low=low,
            entry_high=high,
            stop=stop,
            targets=targets,
            after=str(tl["after"]),
            session=tl.get("session"),
            out_by=str(tl["outBy"]),
            plan=dict(body.get("plan") or {}),
            raw=body,
        )
    except (KeyError, TypeError) as e:
        raise TicketError(f"missing or malformed field: {e}") from e
    # The stop has to sit on the losing side of the whole range, and the targets on the winning side.
    if ticket.long and not (ticket.stop < ticket.entry_low and all(t.price > ticket.entry_high for t in targets)):
        raise TicketError("long ticket: stop must be below the range and targets above it")
    if not ticket.long and not (ticket.stop > ticket.entry_high and all(t.price < ticket.entry_low for t in targets)):
        raise TicketError("short ticket: stop must be above the range and targets below it")
    return ticket


def load_from_desk(db_path: str | Path, session: str) -> tuple[list[Ticket], list[str]]:
    """Tickets for one session from the desk's ledger, read only. Returns (tickets, problems)."""
    path = Path(db_path)
    if not path.exists():
        return [], [f"no desk ledger at {path}: run `npm run desk -- scan` on this computer first"]
    con = sqlite3.connect(f"file:{path}?mode=ro", uri=True)
    try:
        rows = _ticket_rows(con)
    finally:
        con.close()
    return _parse_all(((rid, json.loads(body)) for rid, body in rows), session)


# Best idea first: the desk's own score for the idea (proposals.score, the order the desk ranks its ideas
# in), highest first; tickets without a score last; then by id. The daily caps then cut the weakest, not
# whatever comes last in the alphabet. The ticket JSON itself carries no score, so it is read from the
# ledger. Tickets from a JSON file (`tickets_json`) keep the file's order.
_BY_SCORE = """
    SELECT t.id, t.body FROM tickets t
    LEFT JOIN proposals p ON p.id = json_extract(t.body, '$.proposalId')
    WHERE t.status != 'cancelled'
    ORDER BY p.score IS NULL, p.score DESC, t.id
"""


def _ticket_rows(con: sqlite3.Connection) -> list[tuple[str, str]]:
    try:
        return con.execute(_BY_SCORE).fetchall()
    except sqlite3.OperationalError as e:
        if "no such table: proposals" not in str(e):
            raise
        return con.execute("SELECT id, body FROM tickets WHERE status != 'cancelled' ORDER BY id").fetchall()


def load_from_json(path: str | Path, session: str) -> tuple[list[Ticket], list[str]]:
    data = json.loads(Path(path).read_text())
    if isinstance(data, dict):
        data = [data]
    return _parse_all(((str(d.get("id", i)), d) for i, d in enumerate(data)), session)


def _parse_all(rows, session: str) -> tuple[list[Ticket], list[str]]:
    tickets, problems = [], []
    for rid, body in rows:
        try:
            t = parse_ticket(body)
        except TicketError as e:
            problems.append(f"{rid}: {e}")
            continue
        if t.session == session:
            tickets.append(t)
    return tickets, problems


def alert_ids(db_path: str | Path) -> set[str]:
    """Every alert id in the desk's ledger (empty without a ledger or an alerts table)."""
    path = Path(db_path)
    if not path.exists():
        return set()
    con = sqlite3.connect(f"file:{path}?mode=ro", uri=True)
    try:
        return {r[0] for r in con.execute("SELECT id FROM alerts")}
    except sqlite3.OperationalError:
        return set()
    finally:
        con.close()


def desk_kill_switch(db_path: str | Path) -> bool:
    """True when the desk says stop: its kill switch (`npm run desk -- kill`, state key `kill_switch`) or its
    drawdown halt (state key `halted`, set by the nightly review when the drawdown limit is hit) is on."""
    path = Path(db_path)
    if not path.exists():
        return False
    con = sqlite3.connect(f"file:{path}?mode=ro", uri=True)
    try:
        rows = con.execute("SELECT key, value FROM state WHERE key IN ('kill_switch', 'halted')").fetchall()
    except sqlite3.OperationalError:
        return False
    finally:
        con.close()
    return any(value == "on" for _key, value in rows)
