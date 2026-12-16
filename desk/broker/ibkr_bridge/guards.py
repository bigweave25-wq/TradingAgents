"""Account-level brakes on new tickets, in plain code. Each returns why no new ticket may go out now, or None.

- money: the account (NetLiquidation, as IBKR reports it) is down `max_day_loss_pct` or more since the day's
  first reading, or is under its floor: the larger of `min_net_liquidation` dollars and
  `min_net_liquidation_pct_of_high` percent of the highest value seen. Then the bridge goes close-only: nothing new is sent and
  unfilled entries are cancelled; trades already open keep their stops and still close at the out-by time.
- pace: more than `max_orders_per_hour` order legs went out in the last hour (a runaway guard).
- losses: `max_big_losses_per_day` trades today lost more than `big_loss_r` R. The bridge pauses for the day.
- per ticket: a stock halted now, or more than `max_move_from_close_pct` away from yesterday's close (when
  IBKR gives those numbers), is skipped.

None of these ever blocks a close.
"""

from __future__ import annotations

from datetime import datetime, timedelta, timezone

from .report import r_of


def high_key(mode: str, account: str) -> str:
    """Where the account's highest NetLiquidation is kept, one per mode and account."""
    return f"netliq_high:{mode}:{account}"


def money_hold(p) -> str | None:
    """Close-only: the account is under its floor, or down too much today. Fails closed without a reading."""
    now = p.broker.net_liquidation(p.account)
    if now is None:
        return "IBKR has not reported the account's value (NetLiquidation)"
    start = p.state.first_value(f"netliq:{p.session}", now) if p.send else now  # a dry run writes nothing
    key = high_key(p.settings["mode"], p.account)
    high = p.state.high_value(key, now) if p.send else max(p.state.stored_value(key) or now, now)
    fixed = p.settings.limit("min_net_liquidation") or 0
    half = high * (p.settings.limit("min_net_liquidation_pct_of_high") or 0) / 100
    floor = max(fixed, half)
    if now < floor:
        why = (f"{p.settings.limit('min_net_liquidation_pct_of_high'):g}% of its ${high:,.0f} high"
               if half > fixed else "the fixed floor")
        return f"the account is worth ${now:,.0f}, under the ${floor:,.0f} floor ({why}): close-only"
    down = (start - now) / start * 100 if start > 0 else 0.0
    limit = p.settings.limit("max_day_loss_pct")
    if down >= limit:
        return f"the account is down {down:.1f}% today (${start - now:,.0f}); the limit is {limit:g}%: close-only"
    return None


def pace_hold(p) -> str | None:
    # The ledger stamps events with the computer's clock, so the hour is counted on that clock too.
    since = datetime.now(timezone.utc) - timedelta(hours=1)
    sent = p.state.orders_sent_since(since.isoformat(timespec="seconds"))
    cap = p.settings.limit("max_orders_per_hour")
    return f"{sent} orders sent in the last hour; the cap is {cap}" if sent >= cap else None


def losses_hold(p) -> str | None:
    big = p.settings.limit("big_loss_r")
    rs = [r_of(r) for r in p.state.rows(p.session) if r["status"] == "done"]
    losers = sum(1 for r in rs if r is not None and r <= -big)
    cap = p.settings.limit("max_big_losses_per_day")
    return f"{losers} trades today lost more than {big:g}R: paused for the day" if losers >= cap else None


def quote_problems(p, symbol: str) -> list[str]:
    q = p.broker.quote(symbol)
    out = []
    if q.halted:
        out.append(f"trading in {symbol} is halted")
    if q.price and q.prior_close:
        move = abs(q.price / q.prior_close - 1) * 100
        limit = p.settings.limit("max_move_from_close_pct")
        if move > limit:
            out.append(f"{symbol} is {move:.0f}% from yesterday's close (limit {limit:g}%)")
    return out

