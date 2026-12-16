"""The US stock market's calendar (NYSE), hard-coded for 2026 to 2028: full-day holidays and 1 PM early closes.

The desk computes the same calendar (desk/src/core/calendar.ts) and already moves a ticket's out-by time 15
minutes before an early close. The bridge keeps its own short list so that, whatever a ticket says:
- no order is sent on a day the market is closed;
- on an early-close day the sending window ends as long before the close as it does on a normal day
  (`no_new_entries_after` is 30 minutes before the 4 PM close, so 12:30 PM ET on a 1 PM day);
- the out-by close and the watchdog act before the early close, not hours after it.

Add a year before it starts: outside the years listed, the bridge treats a weekday as a normal full day and
says once a day that its calendar needs updating. One-off closures (a day of mourning, a storm) go in
HOLIDAYS by hand.
"""

from __future__ import annotations

from datetime import date, datetime, time, timedelta
from zoneinfo import ZoneInfo

NY = ZoneInfo("America/New_York")
REGULAR_CLOSE = time(16, 0)
# The desk's out-by on an early-close day is 15 minutes before the close (outByFor in calendar.ts).
OUT_BY_BEFORE_CLOSE = timedelta(minutes=15)
# The watchdog acts 5 minutes after the out-by time: 15:50 ET on a normal day, 12:50 ET on a 1 PM day.
WATCHDOG_BEFORE_CLOSE = timedelta(minutes=10)

COVERED_YEARS = (2026, 2027, 2028)

HOLIDAYS: dict[str, str] = {
    "2026-01-01": "New Year's Day",
    "2026-01-19": "Martin Luther King Jr. Day",
    "2026-02-16": "Presidents' Day",
    "2026-04-03": "Good Friday",
    "2026-05-25": "Memorial Day",
    "2026-06-19": "Juneteenth",
    "2026-07-03": "Independence Day (observed)",
    "2026-09-07": "Labor Day",
    "2026-11-26": "Thanksgiving",
    "2026-12-25": "Christmas",
    "2027-01-01": "New Year's Day",
    "2027-01-18": "Martin Luther King Jr. Day",
    "2027-02-15": "Presidents' Day",
    "2027-03-26": "Good Friday",
    "2027-05-31": "Memorial Day",
    "2027-06-18": "Juneteenth (observed)",
    "2027-07-05": "Independence Day (observed)",
    "2027-09-06": "Labor Day",
    "2027-11-25": "Thanksgiving",
    "2027-12-24": "Christmas (observed)",
    # New Year's Day 2028 is a Saturday: NYSE does not close on Friday 2027-12-31.
    "2028-01-17": "Martin Luther King Jr. Day",
    "2028-02-21": "Presidents' Day",
    "2028-04-14": "Good Friday",
    "2028-05-29": "Memorial Day",
    "2028-06-19": "Juneteenth",
    "2028-07-04": "Independence Day",
    "2028-09-04": "Labor Day",
    "2028-11-23": "Thanksgiving",
    "2028-12-25": "Christmas",
}

# 1 PM ET closes: the day before Independence Day (when that is a trading day and not itself the observed
# holiday), the day after Thanksgiving, and Christmas Eve on a weekday.
EARLY_CLOSES: dict[str, time] = {
    "2026-11-27": time(13, 0),
    "2026-12-24": time(13, 0),
    "2027-11-26": time(13, 0),
    "2028-07-03": time(13, 0),
    "2028-11-24": time(13, 0),
}


def covered(session: str) -> bool:
    return int(session[:4]) in COVERED_YEARS


def holiday(session: str) -> str | None:
    """Why the market is closed all day on `session` (a holiday or the weekend), or None on a trading day."""
    if date.fromisoformat(session).weekday() >= 5:
        return "the weekend"
    return HOLIDAYS.get(session)


def is_trading_day(session: str) -> bool:
    return holiday(session) is None


def close_ny(session: str) -> time | None:
    """The session's close in New York time, or None when the market is closed all day."""
    if not is_trading_day(session):
        return None
    return EARLY_CLOSES.get(session, REGULAR_CLOSE)


def is_early_close(session: str) -> bool:
    return session in EARLY_CLOSES and is_trading_day(session)


def _at(session: str, hhmm: time, tz: str | ZoneInfo) -> datetime:
    zone = tz if isinstance(tz, ZoneInfo) else ZoneInfo(tz)
    return datetime.combine(date.fromisoformat(session), hhmm, tzinfo=zone)


def entry_cutoff(session: str, configured: time, desk_tz: str) -> time:
    """When new entries stop (desk time): the configured time, or on an early-close day the same distance
    before the early close as the configured time is before a normal 4 PM close."""
    if not is_early_close(session):
        return configured
    gap = _at(session, REGULAR_CLOSE, NY) - _at(session, configured, desk_tz)
    early = _at(session, EARLY_CLOSES[session], NY) - gap
    return min(_at(session, configured, desk_tz), early.astimezone(ZoneInfo(desk_tz))).time()


def out_by(session: str, configured: time, desk_tz: str) -> time:
    """A ticket's out-by time (desk time), never later than 15 minutes before an early close."""
    if not is_early_close(session):
        return configured
    early = _at(session, EARLY_CLOSES[session], NY) - OUT_BY_BEFORE_CLOSE
    return min(_at(session, configured, desk_tz), early.astimezone(ZoneInfo(desk_tz))).time()


def watchdog_from(session: str) -> time | None:
    """New York time from which the out-by watchdog acts (None when the market is closed all day)."""
    close = close_ny(session)
    if close is None:
        return None
    return (_at(session, close, NY) - WATCHDOG_BEFORE_CLOSE).time()
