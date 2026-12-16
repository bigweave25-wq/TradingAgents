"""The Interactive Brokers side, through ib_async (the maintained successor of ib_insync).

TWS or IB Gateway must be running and logged in, with the API turned on:
File > Global Configuration > API > Settings: tick "Enable ActiveX and Socket Clients", untick
"Read-Only API" (only once you want orders sent), socket port 7497 for paper, trusted IP 127.0.0.1.
"""

from __future__ import annotations

from datetime import datetime
from zoneinfo import ZoneInfo

from ib_async import IB, ExecutionFilter, LimitOrder, MarketOrder, Order, Stock, StopLimitOrder, StopOrder

from .model import (
    ON_ITS_WAY, CancelNotConfirmed, FillRow, LegResult, OpenOrder, Quote, UnknownStock, of_ticket, parse_ref, ref,
)
from .orders import TIME_IN_FORCE, Bracket
from .tickets import Ticket

NY = ZoneInfo("America/New_York")


def num(value, default: float | None = 0.0) -> float | None:
    """A plain float from an ib_async number. ib_async 3.x gives money and share counts as Decimal, and None
    when IBKR has not sent the value yet; plain float math on those raises TypeError."""
    if value is None:
        return default
    try:
        out = float(value)
    except (TypeError, ValueError):
        return default
    return out if out == out else default  # NaN counts as missing


def _price(value) -> float | None:
    """A real price, or None for IBKR's empty values (None, NaN, -1)."""
    out = num(value, default=None)
    return out if out is not None and out > 0 else None


def commission_of(fill) -> float:
    """The fill's commission and fees, 0 until IBKR's commission report arrives."""
    report = fill.commissionReport
    value = num(report.commissionAndFees if report is not None else None)
    # IBKR has also used a huge number for "not reported yet".
    return value if 0 <= value < 1e6 else 0.0


def last_message(trade) -> str:
    """IBKR's latest message on an order (why it was rejected, say), or ""."""
    for entry in reversed(trade.log or []):
        if entry.message:
            return f"{entry.message} (code {entry.errorCode})" if entry.errorCode else entry.message
    return ""


class IbBroker:
    def __init__(self, host: str, port: int, client_id: int, *, readonly: bool):
        self.ib = IB()
        self._args = dict(host=host, port=port, clientId=client_id, readonly=readonly, timeout=10)
        self._contracts: dict[str, Stock] = {}
        self._listen()
        # Read-only when not sending: then even a bug cannot place an order.
        self.ib.connect(**self._args)

    @classmethod
    def attach(cls, ib) -> "IbBroker":
        """An IbBroker over an existing connection (or a test stand-in), without connecting."""
        broker = cls.__new__(cls)
        broker.ib = ib
        broker._args = {}
        broker._contracts = {}
        broker._listen()
        return broker

    def _listen(self) -> None:
        """Keeps every IBKR error and warning (code and text) for the pass to log."""
        self._errors: list[str] = []
        event = getattr(self.ib, "errorEvent", None)
        if event is not None:
            event += self._on_error

    def _on_error(self, req_id, code, message, contract=None) -> None:
        symbol = f" {contract.symbol}" if contract is not None and getattr(contract, "symbol", "") else ""
        self._errors.append(f"IBKR {code} (request {req_id}{symbol}): {message}")

    def drain_errors(self) -> list[str]:
        out, self._errors = self._errors, []
        return out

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
        wanted = {"NetLiquidation", "TotalCashValue", "BuyingPower", "AvailableFunds", "AccountType", "DayTradesRemaining"}
        return {v.tag: f"{v.value} {v.currency}".strip() for v in self.ib.accountSummary(account) if v.tag in wanted}

    def positions_text(self, account: str) -> list[str]:
        return [
            f"{p.contract.symbol} {num(p.position):g} @ {num(p.avgCost):.2f}"
            for p in self.ib.positions(account)
            if num(p.position)
        ]

    def open_orders_text(self) -> list[str]:
        return [
            f"{t.contract.symbol} {t.order.action} {num(t.order.totalQuantity):g} {t.order.orderType}"
            f" ref={t.order.orderRef or '-'} {t.orderStatus.status}"
            for t in self.ib.reqAllOpenOrders()
        ]

    def contract(self, symbol: str) -> Stock:
        if symbol not in self._contracts:
            c = Stock(symbol, "SMART", "USD")
            qualified = self.ib.qualifyContracts(c)
            if not qualified or qualified[0] is None:
                raise UnknownStock(f"IBKR does not know the stock {symbol}")
            self._contracts[symbol] = qualified[0]
        return self._contracts[symbol]

    def qualify(self, symbol: str) -> None:
        self.contract(symbol)

    def _bridge_fills(self, since: datetime | None = None) -> list[FillRow]:
        out = []
        for f in self.ib.reqExecutions(ExecutionFilter()):
            r = f.execution.orderRef or ""
            if parse_ref(r) is None or (since is not None and f.time is not None and f.time < since):
                continue
            side = "BUY" if f.execution.side == "BOT" else "SELL"
            symbol = f.contract.symbol if f.contract is not None else ""
            out.append(FillRow(r, side, num(f.execution.shares), num(f.execution.price), commission_of(f), symbol))
        return out

    def fills(self, ticket_id: str) -> list[FillRow]:
        """The ticket's fills since midnight New York time (TWS can be set to report older days too)."""
        return of_ticket(self.executions(), ticket_id)

    def executions(self) -> list[FillRow]:
        """Every fill of a bridge order since midnight New York time."""
        midnight = datetime.now(NY).replace(hour=0, minute=0, second=0, microsecond=0)
        return self._bridge_fills(since=midnight)

    def open_orders(self) -> list[OpenOrder]:
        """Every bridge order IBKR still holds, from any client id."""
        return self._bridge_orders(self.ib.reqAllOpenOrders())

    def completed_orders(self) -> list[OpenOrder]:
        """Bridge orders IBKR has finished: filled, cancelled, expired or rejected. A ticket found here was
        sent, even when its entry never filled and the bridge's ledger is lost."""
        return self._bridge_orders(self.ib.reqCompletedOrders(apiOnly=True))

    @staticmethod
    def _bridge_orders(trades) -> list[OpenOrder]:
        out = []
        for t in trades:
            r = t.order.orderRef or ""
            if parse_ref(r) is None:
                continue
            out.append(OpenOrder(r, t.contract.symbol, t.order.action, num(t.order.totalQuantity),
                                 t.orderStatus.status, t.order.orderType, num(t.order.lmtPrice, None)))
        return out

    def position(self, symbol: str, account: str) -> float:
        return self.holdings(account).get(symbol, 0.0)

    def holdings(self, account: str) -> dict[str, float]:
        """Every US stock the account holds, signed shares (+ long, - short). Options and other contracts on
        the same symbol are not shares, so they are left out."""
        out: dict[str, float] = {}
        for p in self.ib.positions(account):
            c = p.contract
            if c.secType != "STK" or c.currency != "USD":
                continue
            out[c.symbol] = out.get(c.symbol, 0.0) + num(p.position)
        return {k: v for k, v in out.items() if v}

    def net_liquidation(self, account: str) -> float | None:
        """The account's net liquidation value in its base currency, or None if IBKR has not sent it."""
        for v in self.ib.accountSummary(account):
            if v.tag == "NetLiquidation":
                return num(v.value, default=None)
        return None

    # The account tags the bridge's checks read at send time.
    ACCOUNT_TAGS = ("NetLiquidation", "AvailableFunds", "DayTradesRemaining")

    def account_values(self, account: str) -> dict[str, float]:
        """NetLiquidation, AvailableFunds and DayTradesRemaining (-1 means no limit), as plain floats; a tag IBKR
        has not sent, or sent empty, is left out."""
        out: dict[str, float] = {}
        for v in self.ib.accountSummary(account):
            if v.tag in self.ACCOUNT_TAGS and v.tag not in out:
                value = num(v.value, default=None)
                if value is not None:
                    out[v.tag] = value
        return out

    def quote(self, symbol: str) -> Quote:
        """A snapshot: last price, yesterday's close and whether trading is halted now. Empty fields without
        market data (delayed data is used when there is no subscription)."""
        contract = self.contract(symbol)
        self.ib.reqMarketDataType(3)
        try:
            tickers = self.ib.reqTickers(contract)
        except Exception:  # noqa: BLE001  (no data is not an error; the checks that need it are skipped)
            return Quote()
        if not tickers:
            return Quote()
        t = tickers[0]
        halted = num(t.halted, default=0.0) or 0.0
        return Quote(_price(t.marketPrice()), _price(t.close), halted > 0)

    def session_open(self, symbol: str, session: str) -> float | None:
        """Today's regular-session open, or None without market data (a paper account shares the live
        account's market-data subscriptions; delayed data is used when there is none)."""
        self.ib.reqMarketDataType(3)
        try:
            bars = self.ib.reqHistoricalData(self.contract(symbol), "", "1 D", "1 day", "TRADES", True, timeout=20)
        except Exception:
            return None
        if bars and str(bars[-1].date) == session:
            return num(bars[-1].open, default=None)
        return None

    # --- writes --------------------------------------------------------------------------------------
    def place(self, t: Ticket, brackets: list[Bracket], account: str) -> list[LegResult]:
        """Sends the brackets and reports each leg's status once IBKR has answered (or after 5 seconds)."""
        contract = self.contract(t.symbol)
        trades = []
        for i, b in enumerate(brackets, 1):
            parent = StopLimitOrder(b.entry.action, b.entry.quantity, b.entry.limit, b.entry.stop)
            target = LimitOrder(b.target.action, b.target.quantity, b.target.limit)
            stop = StopOrder(b.stop.action, b.stop.quantity, b.stop.stop)
            parent.orderId = self.ib.client.getReqId()
            for role, order in (("entry", parent), ("target", target), ("stop", stop)):
                self._common(order, account, ref(t.id, f"{role[0]}{i}"), TIME_IN_FORCE[role])
            # The target and stop are children of the entry: IBKR cancels one when the other fills (as
            # ib_async's own bracketOrder does, no ocaGroup is set; an explicit one with ocaType 0 is not
            # needed and was never verified).
            for order in (target, stop):
                order.orderId = self.ib.client.getReqId()
                order.parentId = parent.orderId
            # The bracket goes live only with its last leg, so the broker never holds an entry without its stop.
            parent.transmit = False
            target.transmit = False
            stop.transmit = True
            for order in (parent, target, stop):
                trades.append(self.ib.placeOrder(contract, order))
        waited = 0.0
        while waited < 5 and any(tr.orderStatus.status in ON_ITS_WAY for tr in trades):
            self.ib.sleep(0.5)
            waited += 0.5
        return [LegResult(tr.order.orderRef, tr.orderStatus.status, last_message(tr)) for tr in trades]

    def _common(self, order: Order, account: str, order_ref: str, tif: str) -> None:
        order.account = account
        order.orderRef = order_ref
        order.tif = tif
        order.outsideRth = False

    def cancel(self, ticket_id: str, entries_only: bool, timeout: float = 10.0) -> int:
        """Cancels the ticket's open orders (only the entries, or all) and waits until IBKR confirms each.
        Cancelling a bracket's entry cancels its target and stop with it. Raises CancelNotConfirmed when an
        order is still live after `timeout` seconds. IBKR lets only the client id that placed an order cancel
        it, so this must run on the bridge's own client id."""
        trades = []
        for trade in self.ib.reqAllOpenOrders():
            parsed = parse_ref(trade.order.orderRef or "")
            if not parsed or parsed[0] != ticket_id or trade.isDone():
                continue
            if entries_only and not parsed[1].startswith("e"):
                continue
            self.ib.cancelOrder(trade.order)
            trades.append(trade)
        waited = 0.0
        while waited < timeout and any(not t.isDone() for t in trades):
            self.ib.sleep(0.5)
            waited += 0.5
        left = [o.ref for o in of_ticket(self.open_orders(), ticket_id)
                if o.live and (not entries_only or o.leg.startswith("e"))]
        if left:
            raise CancelNotConfirmed(f"IBKR has not confirmed the cancel of {', '.join(left)}")
        return len(trades)

    def close(self, ticket_id: str, symbol: str, action: str, quantity: int, account: str,
              limit: float | None = None) -> LegResult:
        """Closes at market, or with a marketable limit order when `limit` is given. Reports IBKR's answer
        once it has one (or after 5 seconds), so a rejected close is noticed."""
        order = MarketOrder(action, quantity) if limit is None else LimitOrder(action, quantity, limit)
        self._common(order, account, ref(ticket_id, "flat"), TIME_IN_FORCE["close"])
        trade = self.ib.placeOrder(self.contract(symbol), order)
        self.ib.sleep(1)
        waited = 1.0
        while waited < 5 and trade.orderStatus.status in ON_ITS_WAY:
            self.ib.sleep(0.5)
            waited += 0.5
        return LegResult(order.orderRef, trade.orderStatus.status, last_message(trade))
