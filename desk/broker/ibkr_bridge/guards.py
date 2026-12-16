"""Account-level brakes on new tickets, in plain code. Each returns why no new ticket may go out now, or None.

- money: the account (NetLiquidation, as IBKR reports it) is down `max_day_loss_pct` or more since the day's
  first reading, or is under its floor: the larger of `min_net_liquidation` dollars and
  `min_net_liquidation_pct_of_high` percent of the highest value seen. Then the bridge goes close-only: nothing new is sent and
  unfilled entries are cancelled; trades already open keep their stops and still close at the out-by time.
  The day's first reading and the high are kept per mode and account, so paper and live never share them.
- half size: under `half_size_below_pct_of_high` percent of the high, each new ticket is sent at half its shares.
- day trades: IBKR's own DayTradesRemaining. At 0 (or no more than today's tickets still open, each of which
  may yet use one) no new same-day ticket goes out; -1 means no limit; a missing value is logged, not blocked.
- late tickets: after the open, a ticket whose stock already trades past the far end of its range is skipped.
- pace: more than `max_orders_per_hour` order legs went out in the last hour (a runaway guard).
- losses: `max_big_losses_per_day` trades today lost more than `big_loss_r` R. The bridge pauses for the day.
- per ticket: a stock halted now, or more than `max_move_from_close_pct` away from yesterday's close (when
  IBKR gives those numbers), is skipped.

None of these ever blocks a close.
"""

from __future__ import annotations

from datetime import datetime, time, timedelta, timezone

from .report import r_of

MARKET_OPEN = time(9, 30)


def high_key(mode: str, account: str) -> str:
    """Where the account's highest NetLiquidation is kept, one per mode and account."""
    return f"netliq_high:{mode}:{account}"


def day_start_key(mode: str, account: str, session: str) -> str:
    """Where the account's first NetLiquidation of the day is kept, one per mode, account and session."""
    return f"netliq:{mode}:{account}:{session}"


def day_start(p, now: float) -> float:
    """The account's first reading today (stored on a pass that sends; a dry run writes nothing). The day the
    key gained the mode and account, the older shared key `netliq:<session>` is read once, and only if it is
    plausibly this account's (within a factor of 2 of now): a $50,000 paper reading is never a $1,500 live
    account's start."""
    key = day_start_key(p.settings["mode"], p.account, p.session)
    stored = p.state.stored_value(key)
    old_key = f"netliq:{p.session}"
    old = p.state.stored_value(old_key) if stored is None else None
    seed = old if old is not None and old / 2 <= now <= old * 2 else now
    if not p.send:
        return stored if stored is not None else seed
    start = p.state.first_value(key, seed)
    if old is not None:
        p.state.forget(old_key)
    return start


def account_high(p, now: float) -> float:
    """The highest NetLiquidation seen for this mode and account (raised and stored on a pass that sends)."""
    key = high_key(p.settings["mode"], p.account)
    return p.state.high_value(key, now) if p.send else max(p.state.stored_value(key) or now, now)


def money_hold(p) -> str | None:
    """Close-only: the account is under its floor, or down too much today. Fails closed without a reading."""
    now = p.broker.net_liquidation(p.account)
    if now is None:
        return "IBKR has not reported the account's value (NetLiquidation)"
    start = day_start(p, now)
    high = account_high(p, now)
    fixed = p.settings.floor("min_net_liquidation") or 0
    pct = p.settings.floor("min_net_liquidation_pct_of_high") or 0
    half = high * pct / 100
    floor = max(fixed, half)
    if now < floor:
        why = f"{pct:g}% of its ${high:,.0f} high" if half > fixed else "the fixed floor"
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


def half_size(p, now: float | None) -> str | None:
    """Why the next ticket goes out at half size (the account is under `half_size_below_pct_of_high` percent
    of its high), or None."""
    pct = p.settings.floor("half_size_below_pct_of_high")
    if not pct or not now:
        return None
    high = account_high(p, now)
    if high > 0 and now < high * pct / 100:
        return (f"half size: the account (${now:,.0f}) is {(1 - now / high) * 100:.0f}% under its ${high:,.0f} high"
                f" (half size under {pct:g}% of the high)")
    return None


def day_trade_hold(p, remaining: float | None, open_today: int) -> str | None:
    """IBKR's DayTradesRemaining decides; the bridge keeps no count of its own. Every ticket opens and closes
    the same day, so at 0 no new ticket goes out, and none while today's tickets still open could use up what
    is left. -1 is no limit. A missing value is unknown: said and logged, not a block."""
    if remaining is None:
        if p.alert.once("day-trades-unknown"):
            text = "IBKR did not report DayTradesRemaining; sending under the bridge's other limits"
            p.say(text)
            if p.send:
                p.state.log("note", text)
        return None
    if remaining < 0:
        return None
    left = int(remaining)
    if left <= open_today:
        still = f", and {open_today} of today's tickets are still open" if open_today else ""
        return f"IBKR reports {left} day trade(s) remaining{still}: no new same-day ticket"
    return None


def past_the_range(p, t, price: float | None) -> str | None:
    """A ticket sent after the open whose stock already trades past the far end of the range: the paper
    engine would call it expired, and sending it would only catch a pullback. None before the open (the open
    check handles a gap) or without a price."""
    if price is None or p.clock.ny.time() < MARKET_OPEN:
        return None
    if (price > t.far) if t.long else (price < t.far):
        return f"{t.symbol} already trades at {price:.2f}, past the far end {t.far:.2f} of the range"
    return None


def quote_problems(p, symbol: str, q=None) -> list[str]:
    q = q if q is not None else p.broker.quote(symbol)
    out = []
    if q.halted:
        out.append(f"trading in {symbol} is halted")
    if q.price and q.prior_close:
        move = abs(q.price / q.prior_close - 1) * 100
        limit = p.settings.limit("max_move_from_close_pct")
        if move > limit:
            out.append(f"{symbol} is {move:.0f}% from yesterday's close (limit {limit:g}%)")
    return out

