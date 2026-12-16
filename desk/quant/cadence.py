"""Weekly review, monthly upgrades (the owner's rule; the desk's twin is desk/src/flow/cadence.ts).

The weekly `improve` run still tries and logs challengers every week, watches the shadow and judges the
champion for drift. But a change to the formula in use (a shadow promoted to champion, the yearly refit
adopted as champion) happens at most once per CADENCE_DAYS. A month of results moves the formula; one lucky
week cannot.

A drift-triggered rollback to the previous champion is not an upgrade, it is a retreat to a version that
was safer: it is always allowed, however recent the last change. It still starts the next wait (a shadow
must not take the restored champion's place the same week) and the report says it overrode the limit.

State: cadence.json in the state folder.
  last_change   date of the last promotion, refit or rollback (YYYY-MM-DD), null if none yet
  kind          "promotion", "refit" or "rollback"
  version       the champion's version after that change
  history       every change, oldest first
"""
from __future__ import annotations

import datetime as dt

CADENCE_DAYS = 28
FILE = "cadence"


def _date(s: str) -> dt.date:
    return dt.date.fromisoformat(s)


def read(st) -> dict:
    return st.get(FILE) or dict(last_change=None, kind=None, version=None, history=[])


def last_change(st) -> str | None:
    return read(st).get("last_change")


def next_change(st, today: str) -> str:
    """The first day the formula may be upgraded again (today when it may be now)."""
    last = last_change(st)
    if not last:
        return today
    nxt = (_date(last) + dt.timedelta(days=CADENCE_DAYS)).isoformat()
    return max(nxt, today)


def change_due(st, today: str) -> bool:
    """May the champion be upgraded (a shadow promoted, a refit adopted) today?"""
    return next_change(st, today) <= today


def days_since(st, today: str) -> int | None:
    last = last_change(st)
    return None if not last else (_date(today) - _date(last)).days


def mark(st, today: str, kind: str, version: int, note: str = "") -> None:
    """Records that the champion changed today, which starts the next wait."""
    c = read(st)
    c["history"] = (c.get("history") or []) + [dict(date=today, kind=kind, version=version, note=note)]
    c.update(last_change=today, kind=kind, version=version)
    st.put(FILE, c)


def summary(st, today: str, would_promote: dict | None = None) -> dict:
    c = read(st)
    return dict(days=CADENCE_DAYS, last_change=c.get("last_change"), kind=c.get("kind"),
                next_change=next_change(st, today), due=change_due(st, today), would_promote=would_promote)
