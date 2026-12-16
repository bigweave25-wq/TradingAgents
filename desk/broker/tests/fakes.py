"""A fake IBKR for the tests: records what the bridge asks for and answers from plain dicts."""

from __future__ import annotations

from ibkr_bridge.cycle import FillRow, UnknownStock


class FakeBroker:
    def __init__(self):
        self.placed, self.cancelled, self.closed = [], [], []
        self.fill_rows: dict[str, list[FillRow]] = {}
        self.positions: dict[str, float] = {}
        self.opens: dict[str, float] = {}
        self.unknown: set[str] = set()
        self.fail: dict[str, Exception] = {}  # method name -> error to raise
        self.connected = True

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
        return list(range(len(brackets) * 3))

    def cancel(self, ticket_id, entries_only):
        self.cancelled.append((ticket_id, entries_only))
        return 1

    def fills(self, ticket_id):
        self._maybe_fail("fills:" + ticket_id)
        return self.fill_rows.get(ticket_id, [])

    def position(self, symbol, account):
        return self.positions.get(symbol, 0.0)

    def positions_text(self, account):
        return [f"{s} {q:g}" for s, q in self.positions.items() if q]

    def session_open(self, symbol, session):
        return self.opens.get(symbol)

    def close(self, ticket_id, symbol, action, quantity, account):
        self.closed.append((symbol, action, quantity))
