"""Part 7: the dollar limits. This file imports nothing from the desk, so no idea, backtest or report can
loosen it. It can only say no.

The limits are the ones in the attached risk_check: stop buying after losing $200 in a day, $500 an order at
most, $3,000 held in total at most.
"""

import math

DAILY_LOSS_STOP = 200.0
MAX_ORDER = 500.0
MAX_EXPOSURE = 3000.0


def _number(x) -> bool:
    return isinstance(x, (int, float)) and not isinstance(x, bool) and math.isfinite(x)


def why_not(order, exposure, daily_pnl, reducing: bool = False, held=None) -> str | None:
    """The reason to refuse an order, or None to allow it. Dollars throughout.

    `reducing` is a sale of something already held, worth `held`. It is never blocked by the loss stop or the
    size limits: a rule that stops you selling after a bad day makes a bad day worse.
    """
    if not _number(order) or order <= 0:
        return "the order size is missing or not above zero"
    if reducing:
        if not _number(held) or held <= 0:
            return "there is nothing to sell"
        return "that would sell more than is held" if order > held * (1 + 1e-9) else None
    if not _number(exposure) or exposure < 0:
        return "the amount already held is missing or negative"
    if not _number(daily_pnl):
        return "today's profit or loss is unknown"
    if daily_pnl <= -DAILY_LOSS_STOP:
        return f"down ${-daily_pnl:,.0f} today, at or past the ${DAILY_LOSS_STOP:,.0f} stop"
    if order > MAX_ORDER:
        return f"${order:,.0f} is over the ${MAX_ORDER:,.0f} order limit"
    if exposure + order > MAX_EXPOSURE:
        return f"would hold ${exposure + order:,.0f}, over the ${MAX_EXPOSURE:,.0f} limit"
    return None


def risk_check(order, exposure, daily_pnl, reducing: bool = False, held=None) -> bool:
    """The attached function's name and answer: True means allowed."""
    return why_not(order, exposure, daily_pnl, reducing, held) is None
