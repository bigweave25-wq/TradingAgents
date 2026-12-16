"""The Interactive Brokers side, through ib_async (the maintained successor of ib_insync).

TWS or IB Gateway must be running and logged in, with the API turned on:
File > Global Configuration > API > Settings: tick "Enable ActiveX and Socket Clients", untick
"Read-Only API" (only once you want orders sent), socket port 7497 for paper, trusted IP 127.0.0.1.
"""

from __future__ import annotations

from ib_async import IB, ExecutionFilter, LimitOrder, MarketOrder, Order, Stock, StopLimitOrder, StopOrder

from .cycle import FillRow, ref
from .orders import Bracket
from .tickets import Ticket


class IbBroker:
    def __init__(self, host: str, port: int, client_id: int, *, readonly: bool):
        self.ib = IB()
        self._args = dict(host=host, port=port, clientId=client_id, readonly=readonly, timeout=10)
        # Read-only when not sending: then even a bug cannot place an order.
        self.ib.connect(**self._args)
        self._contracts: dict[str, Stock] = {}

    def ensure_connected(self, tries: int = 3) -> bool:
        """Reconnects after TWS or IB Gateway restarts or drops the socket. Orders already at IBKR are not
        affected; the bridge only needs the connection to send, cancel and close."""
        for attempt in range(tries):
            if self.ib.isConnected():
                return True
            try:
                self.ib.disconnect()
                self.ib.connect(**self._args)
            except Exception:  # noqa: BLE001
                self.ib.sleep(5 * (attempt + 1))
        return self.ib.isConnected()

    def close_connection(self) -> None:
        self.ib.disconnect()

    # --- reads ---------------------------------------------------------------------------------------
    def managed_accounts(self) -> list[str]:
        return list(self.ib.managedAccounts())

    def summary(self, account: str) -> dict[str, str]:
        wanted = {"NetLiquidation", "TotalCashValue", "BuyingPower", "AvailableFunds", "AccountType"}
        return {v.tag: f"{v.value} {v.currency}".strip() for v in self.ib.accountSummary(account) if v.tag in wanted}

    def positions_text(self, account: str) -> list[str]:
        return [
            f"{p.contract.symbol} {p.position:g} @ {p.avgCost:.2f}"
            for p in self.ib.positions(account)
            if p.position
        ]

    def open_orders_text(self) -> list[str]:
        return [
            f"{t.contract.symbol} {t.order.action} {t.order.totalQuantity:g} {t.order.orderType}"
            f" ref={t.order.orderRef or '-'} {t.orderStatus.status}"
            for t in self.ib.reqAllOpenOrders()
        ]

    def contract(self, symbol: str) -> Stock:
        if symbol not in self._contracts:
            c = Stock(symbol, "SMART", "USD")
            qualified = self.ib.qualifyContracts(c)
            if not qualified or qualified[0] is None:
                raise RuntimeError(f"IBKR does not know the stock {symbol}")
            self._contracts[symbol] = qualified[0]
        return self._contracts[symbol]

    def fills(self, ticket_id: str) -> list[FillRow]:
        out = []
        for f in self.ib.reqExecutions(ExecutionFilter()):
            r = f.execution.orderRef or ""
            if r.startswith(ticket_id + "|"):
                commission = f.commissionReport.commission if f.commissionReport else 0.0
                # IBKR sends a huge number for "not reported yet"
                commission = commission if 0 <= commission < 1e6 else 0.0
                out.append(FillRow(r, "BUY" if f.execution.side == "BOT" else "SELL",
                                   float(f.execution.shares), float(f.execution.price), commission))
        return out

    def position(self, symbol: str, account: str) -> float:
        return float(sum(p.position for p in self.ib.positions(account) if p.contract.symbol == symbol))

    def session_open(self, symbol: str, session: str) -> float | None:
        """Today's regular-session open, or None without market data (a paper account shares the live
        account's market-data subscriptions; delayed data is used when there is none)."""
        self.ib.reqMarketDataType(3)
        try:
            bars = self.ib.reqHistoricalData(self.contract(symbol), "", "1 D", "1 day", "TRADES", True, timeout=20)
        except Exception:
            return None
        if bars and str(bars[-1].date) == session:
            return float(bars[-1].open)
        return None

    # --- writes --------------------------------------------------------------------------------------
    def place(self, t: Ticket, brackets: list[Bracket], account: str) -> list[int]:
        contract = self.contract(t.symbol)
        ids = []
        for i, b in enumerate(brackets, 1):
            parent = StopLimitOrder(b.entry.action, b.entry.quantity, b.entry.limit, b.entry.stop)
            target = LimitOrder(b.target.action, b.target.quantity, b.target.limit)
            stop = StopOrder(b.stop.action, b.stop.quantity, b.stop.stop)
            parent.orderId = self.ib.client.getReqId()
            for leg, order in (("e", parent), ("t", target), ("s", stop)):
                self._common(order, account, ref(t.id, f"{leg}{i}"))
            for order in (target, stop):
                order.orderId = self.ib.client.getReqId()
                order.parentId = parent.orderId
                order.ocaGroup = f"{t.id}|oca{i}"
            # The bracket goes live only with its last leg, so the broker never holds an entry without its stop.
            parent.transmit = False
            target.transmit = False
            stop.transmit = True
            for order in (parent, target, stop):
                self.ib.placeOrder(contract, order)
                ids.append(order.orderId)
        self.ib.sleep(1)
        return ids

    def _common(self, order: Order, account: str, order_ref: str) -> None:
        order.account = account
        order.orderRef = order_ref
        order.tif = "DAY"
        order.outsideRth = False

    def cancel(self, ticket_id: str, entries_only: bool) -> int:
        n = 0
        for trade in self.ib.reqAllOpenOrders():
            r = trade.order.orderRef or ""
            if not r.startswith(ticket_id + "|"):
                continue
            if entries_only and not r.split("|")[-1].startswith("e"):
                continue
            # Cancelling a bracket's entry cancels its target and stop with it.
            self.ib.cancelOrder(trade.order)
            n += 1
        self.ib.sleep(1)
        return n

    def close(self, ticket_id: str, symbol: str, action: str, quantity: int, account: str) -> None:
        order = MarketOrder(action, quantity)
        self._common(order, account, ref(ticket_id, "flat"))
        self.ib.placeOrder(self.contract(symbol), order)
        self.ib.sleep(1)
