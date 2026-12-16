"""A fake IBKR for the tests: records what the bridge asks for and answers from plain lists and dicts."""

from __future__ import annotations

from dataclasses import replace

from ibkr_bridge.model import FillRow, LegResult, OpenOrder, Quote, UnknownStock, of_ticket, parse_ref


def done(order: OpenOrder, status: str) -> OpenOrder:
    return replace(order, status=status)


class FakeBroker:
    def __init__(self):
        self.placed, self.cancelled, self.closed = [], [], []
        self.fill_rows: dict[str, list[FillRow]] = {}
        self.orders: list[OpenOrder] = []
        self.completed: list[OpenOrder] = []  # orders IBKR finished today: filled, cancelled or rejected
        self.positions: dict[str, float] = {}
        self.opens: dict[str, float] = {}
        self.unknown: set[str] = set()
        self.fail: dict[str, Exception] = {}  # method name -> error to raise
        self.connected = True
        self.on_cancel = None  # called inside cancel(), e.g. to make a fill arrive while cancelling
        self.reject: dict[str, str] = {}  # leg ("s1") -> IBKR's message, to reject that leg when placed
        self.errors: list[str] = []
        self.accounts = ["DU1"]
        self.netliq: float | None = 100_000.0
        self.available: float | None = 100_000.0  # AvailableFunds
        self.day_trades: float | None = -1.0  # DayTradesRemaining: -1 no limit, None not reported
        self.quotes: dict[str, Quote] = {}
        self.disconnected = False
        self.close_status = "Submitted"  # what IBKR says to a close order ("Inactive" rejects it)

    def _maybe_fail(self, name):
        if name in self.fail:
            raise self.fail[name]

    def ensure_connected(self):
        self._maybe_fail("ensure_connected")
        return self.connected

    def qualify(self, symbol):
        if symbol in self.unknown:
            raise UnknownStock(f"IBKR does not know the stock {symbol}")

    def place(self, t, brackets, account):
        self._maybe_fail("place")
        self.placed.append((t.id, brackets, account))
        out = []
        for i, b in enumerate(brackets, 1):
            for leg in b.legs:
                name = f"{leg.role[0]}{i}"
                status = "Inactive" if name in self.reject else "PreSubmitted"
                order = OpenOrder(f"{t.id}|{name}", t.symbol, leg.action, leg.quantity, status, leg.order_type, leg.limit)
                if status != "Inactive":
                    self.orders.append(order)
                else:
                    self.completed.append(order)
                out.append(LegResult(order.ref, status, self.reject.get(name, "")))
        return out

    def drain_errors(self):
        out, self.errors = self.errors, []
        return out

    def cancel(self, ticket_id, entries_only):
        self._maybe_fail("cancel")
        self.cancelled.append((ticket_id, entries_only))
        if self.on_cancel:
            self.on_cancel(ticket_id)
        mine = of_ticket(self.orders, ticket_id)
        if entries_only:
            # Cancelling an unfilled entry cancels its target and stop with it.
            brackets = {o.leg[1:] for o in mine if o.leg.startswith("e")}
            gone = [o for o in mine if o.leg[1:] in brackets]
        else:
            gone = mine
        self.orders = [o for o in self.orders if o not in gone]
        self.completed += [done(o, "Cancelled") for o in gone]
        return len(gone)

    def fills(self, ticket_id):
        self._maybe_fail("fills:" + ticket_id)
        return self.fill_rows.get(ticket_id, [])

    def executions(self):
        return [f for rows in self.fill_rows.values() for f in rows]

    def open_orders(self):
        return list(self.orders)

    def completed_orders(self):
        return list(self.completed)

    def fill(self, ticket_id, leg, action, shares, price, commission=0.0):
        """A fill at IBKR: the fill row, and the filled order leaves the open orders."""
        parsed = parse_ref(f"{ticket_id}|{leg}")
        assert parsed
        self.fill_rows.setdefault(ticket_id, []).append(FillRow(f"{ticket_id}|{leg}", action, shares, price, commission))
        self.completed += [done(o, "Filled") for o in self.orders if o.ref == f"{ticket_id}|{leg}"]
        self.orders = [o for o in self.orders if o.ref != f"{ticket_id}|{leg}"]

    def position(self, symbol, account):
        return self.positions.get(symbol, 0.0)

    def holdings(self, account):
        return {s: q for s, q in self.positions.items() if q}

    def positions_text(self, account):
        return [f"{s} {q:g}" for s, q in self.positions.items() if q]

    def session_open(self, symbol, session):
        return self.opens.get(symbol)

    def close(self, ticket_id, symbol, action, quantity, account, limit=None):
        self.closed.append((symbol, action, quantity) if limit is None else (symbol, action, quantity, limit))
        message = "Order rejected (code 201)" if self.close_status == "Inactive" else ""
        return LegResult(f"{ticket_id}|flat", self.close_status, message)

    def net_liquidation(self, account):
        return self.netliq

    def account_values(self, account):
        values = {"NetLiquidation": self.netliq, "AvailableFunds": self.available,
                  "DayTradesRemaining": self.day_trades}
        return {k: v for k, v in values.items() if v is not None}

    def quote(self, symbol):
        return self.quotes.get(symbol, Quote())

    def managed_accounts(self):
        return list(self.accounts)

    def close_connection(self):
        self.disconnected = True
