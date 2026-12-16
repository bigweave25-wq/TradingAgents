"""Hard limits, in plain code. No ticket, setting or AI agent can talk its way past them.

Two kinds of check:
- the account: paper mode trades only a paper account (DU...); live mode needs every live switch on;
- each ticket: today's session, the bucket, the plan, the size caps, shorting, the day's budget.
"""

from __future__ import annotations

import os

from .orders import rounding_problem, unsupported_plan
from .settings import LIVE_PHRASE, Settings
from .tickets import Ticket


class Refusal(RuntimeError):
    """The bridge will not trade in this situation. It stops instead of guessing."""


def choose_account(settings: Settings, managed: list[str]) -> str:
    """The account the bridge will trade, after checking it is the kind the mode allows."""
    managed = [a for a in managed if a]
    if not managed:
        raise Refusal("IBKR reported no accounts for this login")
    wanted = settings["account"] or (settings["live"]["account"] if settings.live else "")
    if wanted:
        if wanted not in managed:
            raise Refusal(f"account {wanted} is not one this login manages ({', '.join(managed)})")
        account = wanted
    elif len(managed) == 1:
        account = managed[0]
    else:
        raise Refusal(f'this login manages {len(managed)} accounts; set "account" in settings.json')

    is_paper = any(account.startswith(p) for p in settings["paper_account_prefixes"])
    if not settings.live:
        if not is_paper:
            raise Refusal(
                f"mode is paper but account {account} is not a paper account. Log TWS into your paper "
                "account (port 7497) or IB Gateway paper (4002)."
            )
        return account

    live = settings["live"]
    problems = []
    if not live["enabled"]:
        problems.append('"live.enabled" is false')
    if not live["account"] or live["account"] != account:
        problems.append(f'"live.account" must be exactly {account}')
    if is_paper:
        problems.append(f"{account} is a paper account; use mode paper")
    if os.environ.get(live["confirm_env"], "") != LIVE_PHRASE:
        problems.append(f'{live["confirm_env"]} must be set to "{LIVE_PHRASE}"')
    if problems:
        raise Refusal("live trading is locked: " + "; ".join(problems))
    return account


def ticket_problems(
    t: Ticket,
    settings: Settings,
    *,
    session: str,
    tickets_sent_today: int,
    notional_sent_today: float,
    holdings: dict[str, float] | None = None,
    order_symbols: set[str] | frozenset[str] = frozenset(),
) -> list[str]:
    """Every reason not to send this ticket today. Empty means it may go. `holdings` is what the account
    holds (symbol -> shares); `order_symbols` the stocks with a live bridge order at IBKR."""
    out = []
    held = (holdings or {}).get(t.symbol, 0)
    if held:
        out.append(f"the account already holds {held:+g} {t.symbol}: the bridge only trades stocks it can keep apart")
    if t.symbol in order_symbols:
        out.append(f"the bridge already has orders working in {t.symbol}")
    if t.session != session:
        out.append(f"for session {t.session}, not today ({session})")
    if t.bucket not in settings["buckets"]:
        out.append(f'bucket "{t.bucket}" is not in settings "buckets"')
    for reason in (unsupported_plan(t), rounding_problem(t)):
        if reason:
            out.append(reason)
    if t.quantity < 1:
        out.append("size is 0 shares")
    if not t.long and not settings.limit("allow_short"):
        out.append('a short, and "allow_short" is off: shorts stay off until the margin-account checks'
                   ' (borrow, SSR, day-trade rule) are built')
    if t.near < settings.limit("min_price"):
        out.append(f"price under ${settings.limit('min_price')}")
    if t.quantity > settings.limit("max_shares_per_ticket"):
        out.append(f"{t.quantity} shares is over the {settings.limit('max_shares_per_ticket')} share cap")
    notional = t.quantity * t.far
    if notional > settings.limit("max_notional_per_ticket"):
        out.append(f"${notional:,.0f} is over the ${settings.limit('max_notional_per_ticket'):,} per-ticket cap")
    if notional_sent_today + notional > settings.limit("max_notional_per_day"):
        out.append(f"would take today's total over the ${settings.limit('max_notional_per_day'):,} day cap")
    if tickets_sent_today >= settings.limit("max_new_tickets_per_day"):
        out.append(f"today's {settings.limit('max_new_tickets_per_day')} tickets are already sent")
    return out


def paper_record_problems(rows, live: dict, mismatch_times: list[str] = ()) -> list[str]:
    """Live unlocks only after the bridge itself ran cleanly on paper, with real fills and real exits:
    - at least `min_paper_sessions` trading days with tickets sent in paper mode;
    - every paper ticket finished (none left sending, sent, working or flat);
    - at least `min_filled_trades` trades that filled and got out, among them `min_out_by_closes` closed at
      the out-by time and `min_stop_or_target_exits` that hit a stop or a target;
    - no mismatch between IBKR and the bridge's ledger during the last `min_paper_sessions` sessions.
    This tests the plumbing, not the strategy: the desk's money gate judges the strategy."""
    paper = [r for r in rows if r["mode"] == "paper" and r["status"] != "skipped"]
    sessions = sorted({r["session"] for r in paper})
    need = live["min_paper_sessions"]
    out = []
    if len(sessions) < need:
        out.append(f"the bridge has {len(sessions)} paper session(s) with orders; live needs {need}")
    stuck = [r for r in paper if r["status"] in ("sending", "sent", "working", "flat")]
    if stuck:
        out.append(f"{len(stuck)} paper ticket(s) never finished cleanly; see `python -m ibkr_bridge report`")
    out += exit_problems([r for r in paper if r["status"] == "done" and filled(r)], live)
    since = sessions[-need] if len(sessions) >= need else (sessions[0] if sessions else "")
    recent = [t for t in mismatch_times if t[:10] >= since]
    if recent:
        out.append(f"{len(recent)} mismatch(es) between IBKR and the bridge in the last {need} paper sessions")
    return out


def filled(row) -> bool:
    """A finished row that really traded: shares filled, or an exit recorded. A ticket settled on a later
    day without its fills ("found flat later") proves nothing about the plumbing."""
    try:
        shares = row["filled"]
    except (KeyError, IndexError):
        shares = None
    return bool((shares or 0) > 0 or (row["exits"] or ""))


def exit_problems(done, live: dict) -> list[str]:
    kinds = [set((r["exits"] or "").split(",")) - {""} for r in done]
    filled = len(kinds)
    closes = sum("close" in k for k in kinds)
    stops_or_targets = sum(bool(k & {"stop", "target"}) for k in kinds)
    out = []
    if filled < live["min_filled_trades"]:
        out.append(f"{filled} paper trade(s) filled and exited; live needs {live['min_filled_trades']}")
    if closes < live["min_out_by_closes"]:
        out.append(f"{closes} out-by close(s) on paper; live needs {live['min_out_by_closes']}")
    if stops_or_targets < live["min_stop_or_target_exits"]:
        out.append(f"{stops_or_targets} stop or target exit(s) on paper; live needs {live['min_stop_or_target_exits']}")
    return out
