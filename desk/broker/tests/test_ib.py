"""The IBKR side, with real ib_async objects and a stand-in for the connection (no TWS needed)."""

from __future__ import annotations

import sys
from datetime import datetime, timezone
from decimal import Decimal
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

ib_async = pytest.importorskip("ib_async")
from ib_async import CommissionReport, Execution, Fill, Position, Stock  # noqa: E402

from ibkr_bridge.cycle import tally  # noqa: E402
from ibkr_bridge.ib import IbBroker  # noqa: E402

TID = "ticket:2026-12-15:AAPL:rico-breakout-long@abc"


def fill(ref, side, shares, price, commission):
    execution = Execution(execId=ref, side=side, shares=shares, price=price, orderRef=ref)
    report = None if commission == "none" else CommissionReport(execId=ref, commissionAndFees=commission)
    return Fill(Stock("AAPL", "SMART", "USD"), execution, report, datetime.now(timezone.utc))


class StubIB:
    """Answers the calls IbBroker makes, the way ib_async 3.1 does: Decimal numbers, None for missing ones."""

    def __init__(self, fills=(), positions=()):
        self._fills = list(fills)
        self._positions = list(positions)

    def reqExecutions(self, _filter=None):
        return self._fills

    def positions(self, _account=""):
        return self._positions

    def isConnected(self):
        return True

    def sleep(self, _s=0):
        return True


def test_real_ib_async_fills_with_decimals_and_missing_commission():
    fills = [
        fill(f"{TID}|e1", "BOT", Decimal("12"), Decimal("100.2"), "none"),  # commission report not in yet
        fill(f"{TID}|e2", "BOT", Decimal("13"), Decimal("100.3"), Decimal("1.05")),
        fill(f"{TID}|t1", "SLD", Decimal("12"), Decimal("104.9"), None),  # report in, number missing
        fill(f"{TID}|s2", "SLD", None, None, Decimal("1.00")),  # a bare execution with no size yet
        fill("someone-else|e1", "BOT", Decimal("5"), Decimal("1"), Decimal("1")),
    ]
    broker = IbBroker.attach(StubIB(fills=fills))
    rows = broker.fills(TID)
    assert [r.ref.split("|")[1] for r in rows] == ["e1", "e2", "t1", "s2"]
    assert all(isinstance(x, float) for r in rows for x in (r.shares, r.price, r.commission))
    t = tally(rows, long=True)
    assert t.entry_qty == 25 and t.exit_qty == 12
    assert isinstance(t.pnl, float)


def test_position_with_decimal_and_none():
    aapl = Stock("AAPL", "SMART", "USD")
    broker = IbBroker.attach(StubIB(positions=[Position("DU1", aapl, Decimal("25"), Decimal("100.2")),
                                               Position("DU1", aapl, None, None)]))
    assert broker.position("AAPL", "DU1") == 25.0


def test_place_reports_each_legs_status_and_ibkrs_message():
    import json

    from ib_async import OrderStatus, Trade, TradeLogEntry

    from ibkr_bridge.orders import brackets_for
    from ibkr_bridge.tickets import parse_ticket

    body = json.loads((Path(__file__).parent / "desk_tickets.json").read_text())[0]
    t = parse_ticket(body)

    class Client:
        n = 0

        def getReqId(self):
            Client.n += 1
            return Client.n

    class PlacingIB(StubIB):
        client = Client()

        def qualifyContracts(self, c):
            return [c]

        def placeOrder(self, contract, order):
            placed.append(order)
            status = "Inactive" if order.orderRef.endswith("|s2") else "PreSubmitted"
            log = [TradeLogEntry(datetime.now(timezone.utc), status, "Order rejected" if status == "Inactive" else "", 201 if status == "Inactive" else 0)]
            return Trade(contract, order, OrderStatus(orderId=order.orderId, status=status), [], log)

    placed = []
    legs = IbBroker.attach(PlacingIB()).place(t, brackets_for(t), "DU1")
    # Entries end with the day; the stop and target stay at IBKR if the bridge dies (B8).
    assert {o.orderRef.rpartition("|")[2]: o.tif for o in placed} == {
        "e1": "DAY", "t1": "GTC", "s1": "GTC", "e2": "DAY", "t2": "GTC", "s2": "GTC"}
    assert len(legs) == 6
    assert all(o.ocaGroup == "" for o in placed)  # bracket children are one-cancels-other at IBKR by parentId
    assert [o.parentId for o in placed] == [0, 1, 1, 0, 4, 4]
    assert [leg.ref.rpartition("|")[2] for leg in legs if leg.rejected] == ["s2"]
    assert "Order rejected (code 201)" in [leg.message for leg in legs if leg.rejected][0]


def test_account_value_and_quote_from_real_ib_async_objects():
    from ib_async import AccountValue, Ticker

    class Quoting(StubIB):
        def accountSummary(self, _account=""):
            return [AccountValue("DU1", "NetLiquidation", "100250.5", "USD", "")]

        def qualifyContracts(self, *cs):
            return list(cs)

        def reqMarketDataType(self, _t):
            pass

        def reqTickers(self, contract):
            return [Ticker(contract=contract, last=101.0, close=100.0, halted=2.0)]

    broker = IbBroker.attach(Quoting())
    assert broker.net_liquidation("DU1") == 100250.5
    q = broker.quote("AAPL")
    assert (q.price, q.prior_close, q.halted) == (101.0, 100.0, True)

    class NoData(Quoting):
        def reqTickers(self, contract):
            return [Ticker(contract=contract)]  # nothing filled in: no market data

    q = IbBroker.attach(NoData()).quote("AAPL")
    assert (q.price, q.prior_close, q.halted) == (None, None, False)


def test_holdings_count_only_us_stock_shares():
    from ib_async import Option

    aapl = Stock("AAPL", "SMART", "USD")
    aapl.secType = "STK"
    call = Option("AAPL", "20270115", 200, "C", "SMART", currency="USD")
    foreign = Stock("AAPL", "SMART", "EUR")
    broker = IbBroker.attach(StubIB(positions=[Position("DU1", aapl, Decimal("15"), Decimal("100")),
                                               Position("DU1", call, Decimal("10"), Decimal("3")),
                                               Position("DU1", foreign, Decimal("7"), Decimal("90"))]))
    assert broker.position("AAPL", "DU1") == 15.0


def test_close_reports_ibkrs_answer():
    from ib_async import OrderStatus, Trade, TradeLogEntry

    class ClosingIB(StubIB):
        def qualifyContracts(self, c):
            return [c]

        def placeOrder(self, contract, order):
            log = [TradeLogEntry(datetime.now(timezone.utc), "Inactive", "No trading permissions", 201)]
            return Trade(contract, order, OrderStatus(orderId=1, status="Inactive"), [], log)

    leg = IbBroker.attach(ClosingIB()).close(TID, "AAPL", "SELL", 12, "DU1")
    assert leg.rejected and leg.ref == f"{TID}|flat" and "code 201" in leg.message


def test_completed_orders_are_read_for_the_bridges_tickets():
    from ib_async import LimitOrder, OrderStatus, Trade

    entry = LimitOrder("BUY", Decimal("12"), 100.5, orderRef=f"{TID}|e1")
    other = LimitOrder("BUY", Decimal("1"), 1.0, orderRef="by hand")

    class Completed(StubIB):
        def reqCompletedOrders(self, apiOnly):
            assert apiOnly
            aapl = Stock("AAPL", "SMART", "USD")
            return [Trade(aapl, entry, OrderStatus(status="Cancelled"), [], []),
                    Trade(aapl, other, OrderStatus(status="Filled"), [], [])]

    done = IbBroker.attach(Completed()).completed_orders()
    assert [(o.ref, o.status, o.quantity, o.limit) for o in done] == [(f"{TID}|e1", "Cancelled", 12.0, 100.5)]


def test_account_values_for_the_send_time_checks():
    """NetLiquidation, AvailableFunds and DayTradesRemaining (-1: no limit) as floats; an empty tag is left out."""
    from ib_async import AccountValue

    class Summary(StubIB):
        def __init__(self, values):
            super().__init__()
            self.values = values

        def accountSummary(self, _account=""):
            return self.values

    broker = IbBroker.attach(Summary([
        AccountValue("U1", "NetLiquidation", "1500.25", "USD", ""),
        AccountValue("U1", "AvailableFunds", "1420", "USD", ""),
        AccountValue("U1", "DayTradesRemaining", "-1", "", ""),
        AccountValue("U1", "BuyingPower", "5680", "USD", ""),
    ]))
    assert broker.account_values("U1") == {"NetLiquidation": 1500.25, "AvailableFunds": 1420.0,
                                           "DayTradesRemaining": -1.0}
    empty = IbBroker.attach(Summary([AccountValue("U1", "DayTradesRemaining", "", "", "")]))
    assert empty.account_values("U1") == {}
