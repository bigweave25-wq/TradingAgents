"""python -m ibkr_bridge <command> [--send]

  check     connect, show the account, cash, positions and open orders, and say whether it may trade
  tickets   today's desk tickets and what the bridge would send (no connection needed)
  cycle     one pass: send new tickets, watch sent ones, flatten at the out-by time
  run       cycle every --every seconds until the last ticket's out-by time has passed; --manage-only sends
            no new tickets and only manages trades left from earlier days (the server uses it when the
            morning pull fails)
  flatten   now: cancel every order the bridge sent today and close the shares it holds;
            --all-sessions also closes tickets from earlier days that never finished. While `run` is
            running, --send asks it to do this (a FLATTEN file) instead of connecting
  watchdog  after the out-by time: warn in Telegram about any bridge ticket still open at IBKR and, with
            --send and "watchdog": {"flatten": true}, close it (run by its own timer, see CLOUD.md)
  status    what the bridge has sent, from its own ledger
  report    the go-live scorecard: trades, R, P&L, entry slippage, and whether every day ended flat
  pull      on a server: fetch today's desk ledger from GitHub (see pull.py); --wait-until HH:MM keeps
            retrying (New York time) while the morning scan's upload is late
  reset-high  forget the account's highest value (its floor is a share of it); run after a withdrawal.
            The next pass with --send starts the high again from the account's value then

Nothing is sent to IBKR without --send. Without it the bridge connects read-only and prints what it would do.
"""

from __future__ import annotations

import argparse
import sys
from datetime import datetime, timezone

from .cycle import NY, Alerts, hhmm
from .flatten import flatten_session
from .orders import brackets_for, describe
from .safety import Refusal, choose_account, paper_record_problems, ticket_problems
from .settings import load_settings
from .sizing import fit_to_caps
from .state import open_state
from .lock import AlreadyRunning, single_bridge
from .reconcile import reconcile
from .runner import EXIT_ALREADY_RUNNING, EXIT_NO_CONNECTION, EXIT_NO_LEDGER, EXIT_REFUSED, Day
from .tickets import alert_ids, desk_kill_switch, load_from_desk, load_from_json
from .watchdog import ask_bridge_to_flatten, run_watchdog


def _tickets(settings, session):
    """Today's tickets and any problems reading them. Live mode trades only tickets the desk filed for one of
    its own alerts: a tickets_json file is refused, and a ticket whose alert is not in the ledger is dropped."""
    src = settings.path("tickets_json")
    if src and settings.live:
        raise Refusal('live mode takes tickets only from the desk\'s ledger; remove "tickets_json" from settings.json')
    tickets, problems = load_from_json(src, session) if src else load_from_desk(settings.path("desk_db"), session)
    if not settings.live:
        return tickets, problems
    known = alert_ids(settings.path("desk_db"))
    for t in tickets:
        if t.alert_id not in known:
            problems.append(f"{t.id}: its alert {t.alert_id} is not in the desk's ledger, so it is not traded live")
    return [t for t in tickets if t.alert_id in known], problems


def _kill(settings, phone=None) -> bool:
    """The kill switch, read again on every pass: a Kill tap seen on GitHub (phone_kill.py, asked first so it
    can turn STOP on), the desk's kill switch or drawdown halt in its ledger, or a file named STOP."""
    tapped = phone.check() if phone is not None else False
    return tapped or desk_kill_switch(settings.path("desk_db")) or (settings.root / "STOP").exists()


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(prog="ibkr_bridge", description=__doc__, formatter_class=argparse.RawTextHelpFormatter)
    ap.add_argument("command", choices=["check", "tickets", "cycle", "run", "flatten", "status", "report", "pull",
                                        "watchdog", "reset-high"])
    ap.add_argument("--send", action="store_true", help="actually send orders to IBKR (default: dry run)")
    ap.add_argument("--settings", default=None, help="settings file (default: desk/broker/settings.json)")
    ap.add_argument("--every", type=int, default=60, help="seconds between cycles for `run` (default 60)")
    ap.add_argument("--all-sessions", action="store_true", help="`flatten`: also tickets from earlier days")
    ap.add_argument("--repull", action="store_true",
                    help="`run`: fetch a newer morning ledger from GitHub if one appears before place_from_ny")
    ap.add_argument("--wait-until", default=None, help="`pull`: keep retrying until this New York time, e.g. 09:25")
    ap.add_argument("--manage-only", action="store_true",
                    help="`run`: no new tickets; only manage and close trades left from earlier days")
    args = ap.parse_args(argv)

    settings = load_settings(args.settings)
    now = datetime.now(timezone.utc)
    session = now.astimezone(NY).date().isoformat()
    banner = f"IBKR bridge, {settings['mode'].upper()} mode, {'SENDING ORDERS' if args.send else 'dry run'}"
    print(banner)

    from .notify import load_env, telegram

    env = load_env(settings.root.parent.parent / ".env")

    if args.command == "pull":
        return _pull(settings, env, session, args.wait_until)

    if args.command == "reset-high":
        state = open_state(settings)
        gone = state.forget_prefix(f"netliq_high:{settings['mode']}:")
        print(f"Forgot {gone} stored high{'' if gone == 1 else 's'} for {settings['mode']} mode.")
        return 0

    if args.command == "report":
        from .report import report_text

        state = open_state(settings)
        print(report_text(state.rows()))
        return 0

    if args.command == "status":
        state = open_state(settings)
        rows = state.rows()
        for r in rows:
            pnl = "" if r["pnl"] is None else f" P&L ${r['pnl']:,.2f}"
            print(f"{r['session']} {r['symbol']:6} {r['status']:8} {r['quantity']} sh{pnl}  {r['note'] or ''}")
        if not rows:
            print("Nothing sent yet.")
        return 0

    if args.command == "watchdog":
        return _watchdog(settings, env, session, args.send)

    if args.manage_only and args.command != "run":
        print("REFUSED: --manage-only is for `run`")
        return EXIT_REFUSED
    try:
        tickets, problems = ([], []) if args.manage_only else _tickets(settings, session)
    except Refusal as e:
        print(f"REFUSED: {e}")
        return EXIT_REFUSED
    for p in problems:
        print(f"note: {p}")

    if args.command == "tickets":
        state = open_state(settings)
        # No connection here: the account's own caps (share of NetLiquidation and AvailableFunds, half size,
        # day trades left) are checked at send time. A "would send" counts against the day's caps, as a send would.
        count, notional = state.day_totals(session, settings["mode"])
        if not tickets:
            print(f"No tickets for {session}.")
        for t in tickets:
            fit = fit_to_caps(t, settings)
            if fit.ticket is None:
                print(f"{t.symbol} ({t.id})\n  -> SKIP: {fit.note}")
                continue
            t = fit.ticket
            print(describe(t, brackets_for(t)) + (f"\n  ({fit.note})" if fit.note else ""))
            if state.was_sent(t.id):
                print("  -> already sent")
                continue
            why = ticket_problems(t, settings, session=session, tickets_sent_today=count, notional_sent_today=notional)
            print("  -> " + ("SKIP: " + "; ".join(why) if why else "would send"))
            if not why:
                count, notional = count + 1, notional + t.quantity * t.far
        print("(The account's own caps, half size and IBKR's day trades left are checked when sending.)")
        return 0

    if args.send and args.command in ("cycle", "run", "flatten"):
        try:
            lock = single_bridge(settings.path("state_db").with_suffix(".lock"))  # noqa: F841  (held until exit)
        except AlreadyRunning as e:
            if args.command == "flatten":
                ask_bridge_to_flatten(settings, all_sessions=args.all_sessions)
                which = "today's and earlier days' tickets" if args.all_sessions else "today's tickets"
                print(f"The bridge is running: asked it to flatten {which} on its next pass (within a minute).")
                return 0
            print(f"REFUSED: {e}")
            return EXIT_ALREADY_RUNNING
    if args.manage_only and not _left_open(settings, session, today=True):
        print(f"Nothing to manage for {session}: no new tickets and nothing left open from earlier days.")
        return EXIT_NO_LEDGER

    from .ib import IbBroker  # imported here so `tickets` and `status` work without ib_async installed

    try:
        broker = IbBroker(settings["host"], settings["port"], _client_id(settings, args.command, args.send),
                          readonly=not args.send)
    except Exception as e:  # noqa: BLE001
        print(f"Could not connect to TWS/IB Gateway at {settings['host']}:{settings['port']}: {e}")
        print("Is TWS running and logged in, with the API enabled on that port? See desk/broker/README.md.")
        return EXIT_NO_CONNECTION
    try:
        account = choose_account(settings, broker.managed_accounts())
    except Refusal as e:
        print(f"REFUSED: {e}")
        broker.close_connection()
        return EXIT_REFUSED

    state = open_state(settings)
    # Only the commands that open trades are locked: check and flatten always work, so a live position can
    # always be closed. The paper record is read from the paper ledger, and only paper mismatches count.
    if settings.live and args.command in ("cycle", "run") and not args.manage_only:
        paper = open_state(settings, paper=True)
        try:
            problems = paper_record_problems(paper.rows(), settings["live"], paper.mismatch_times(mode="paper"))
        finally:
            paper.close()
        if problems:
            print("REFUSED: live trading is locked: " + "; ".join(problems))
            state.close()
            broker.close_connection()
            return EXIT_REFUSED
    notify = telegram(env) if settings["telegram"] and args.send else (lambda _t: None)
    alert = Alerts(notify, f"[{settings['mode'].upper()} IBKR]")
    from .phone_kill import from_env as phone_kill_from_env

    def today() -> str:
        return datetime.now(timezone.utc).astimezone(NY).date().isoformat()

    phone_kill = phone_kill_from_env(env, settings.root, today, lambda t: alert.notify(f"{alert.prefix} {t}"))
    try:
        if args.command == "check":
            print(f"Account {account}: allowed in {settings['mode']} mode.")
            for k, v in sorted(broker.summary(account).items()):
                print(f"  {k}: {v}")
            print("Positions: " + (", ".join(broker.positions_text(account)) or "none"))
            print("Open orders: " + (", ".join(broker.open_orders_text()) or "none"))
            print(f"Kill switch: {'ON' if _kill(settings, phone_kill) else 'off'}. Tickets for {session}: {len(tickets)}.")
            return 0

        if args.command == "flatten":
            done = flatten_session(broker, state, settings, account, session, send=args.send, notify=notify,
                                   why="by hand", all_sessions=args.all_sessions)
            print(done.summary() if args.send else f"{done.tickets} ticket(s) would be flattened (dry run).")
            return 0

        def load() -> list:
            return [] if args.manage_only else _tickets(settings, session)[0]

        day = Day(broker, state, settings, account, session, tickets, args.send, notify, alert,
                  kill=lambda: _kill(settings, phone_kill), load_tickets=load, every=args.every)
        day.hold = startup_check(broker, state, settings, account, session, tickets, send=args.send, notify=notify)
        if args.manage_only:
            day.hold = day.hold or "no morning ledger today: only trades left from earlier days are managed"
        if args.command == "cycle":
            day.one_pass()
            return 0

        # run: loop until every ticket's out-by time (desk zone) has passed and nothing is left open.
        from .commands import from_env

        day.phone = from_env(env) if args.send else None
        if args.repull:
            day.repull = _repull(settings, env, session)
        if day.phone:
            day.phone.skip_backlog()
        started = f"{len(tickets)} ticket(s)"
        if args.manage_only:
            started = f"no new tickets today, only closing trades left from earlier days ({_left_open(settings, session)})"
        notify(f"[{settings['mode'].upper()} IBKR] bridge started for {session}: {started}, account {account}."
               + (" Commands: /status /stop /resume /flatten" if day.phone else ""))
        return day.run(broker.ib.sleep)
    finally:
        state.close()
        broker.close_connection()


def startup_check(broker, state, settings, account, session, tickets, *, send, notify) -> str | None:
    """Compares IBKR with the bridge's ledger. Returns why new tickets are on hold today, or None."""
    found = reconcile(broker, state, settings, account, session, tickets, send=send)
    mode = settings["mode"].upper()
    for note in found.notes:
        print(note)
        notify(f"[{mode} IBKR] {note}")
    if not found.mismatches:
        return None
    for m in found.mismatches:
        print(f"MISMATCH: {m}")
        if send:
            state.log("mismatch", m)
    notify(f"[{mode} IBKR] MISMATCH between IBKR and the bridge's ledger. No new tickets today; what was sent is"
           " still managed. Check IBKR Mobile:\n- " + "\n- ".join(found.mismatches))
    return "IBKR and the bridge's ledger disagree (see the MISMATCH lines above)"


def _client_id(settings, command: str, send: bool) -> int:
    """`check` and a dry-run `flatten` use their own ids, so they work while the bridge runs. Anything that
    sends uses the bridge's id: IBKR lets only the client that placed an order cancel it."""
    ids = settings.client_ids()
    if command == "check" or (command == "flatten" and not send):
        return ids[command]
    return ids["run"]


def _watchdog(settings, env, session: str, send: bool) -> int:
    from .ib import IbBroker
    from .notify import telegram

    notify = telegram(env) if settings["telegram"] else (lambda _t: None)

    def connect(client_id: int, readonly: bool):
        return IbBroker(settings["host"], settings["port"], client_id, readonly=readonly)

    def account_of(broker) -> str:
        return choose_account(settings, broker.managed_accounts())

    state = open_state(settings)
    try:
        return run_watchdog(settings, state, session, account_of, connect, notify, send=send,
                            now=datetime.now(timezone.utc))
    except Refusal as e:
        print(f"REFUSED: {e}")
        return EXIT_REFUSED
    except Exception as e:  # noqa: BLE001  (a watchdog that cannot look must say so)
        print(f"WATCHDOG FAILED: {e}")
        notify(f"[{settings['mode'].upper()} IBKR] WATCHDOG could not check IBKR ({e}). Check IBKR Mobile now.")
        return EXIT_NO_CONNECTION
    finally:
        state.close()


def _pull(settings, env, session, wait_until) -> int:
    import time

    from .notify import telegram
    from .pull import PullError, pull, scanned_today

    dest = settings.path("desk_db")
    while True:
        try:
            print(pull(dest, env, session))
            return 0
        except PullError as e:
            now = datetime.now(timezone.utc).astimezone(NY)
            if wait_until and now.time() < hhmm(wait_until):
                print(f"{now:%H:%M} ET  not yet: {e}. Retrying in 2 minutes.")
                time.sleep(120)
                continue
            if dest.exists() and scanned_today(dest, session):
                # A restart later in the day: the morning ledger is already here, so keep managing the day.
                print(f"Could not pull again ({e}); using today's morning ledger already on disk.")
                return 0
            print(f"PULL FAILED: {e}")
            left = _left_open(settings, session)
            if left:
                print(f"Still open from earlier days: {left}")
            if settings["telegram"]:
                telegram(env)(f"[{settings['mode'].upper()} IBKR] no new trades today: could not get today's desk"
                              f" ledger ({e})." + (f" Still open from earlier days: {left}. The bridge still"
                                                   " manages and closes these." if left else ""))
            return EXIT_NO_LEDGER


def _left_open(settings, session: str, *, today: bool = False) -> str:
    """Unfinished tickets from earlier days (and today's too, with `today`), as "AAPL from 2026-12-15, ...";
    "" when there are none or the bridge has no ledger yet."""
    path = settings.state_path()
    if not path.exists():
        return ""
    state = open_state(settings)
    try:
        rows = state.earlier_unfinished(session) + (state.rows(session, unfinished=True) if today else [])
    finally:
        state.close()
    return ", ".join(f"{r['symbol']} from {r['session']}" for r in rows)


def _repull(settings, env, session):
    """For `run --repull`: fetch a newer morning ledger if one appears before `place_from_ny`."""
    from .pull import PullError, pull

    def repull() -> None:
        try:
            line = pull(settings.path("desk_db"), env, session)
        except PullError as e:
            print(f"repull: {e}")
            return
        if not line.startswith("unchanged"):
            print(f"repull: newer morning ledger: {line}")

    return repull


if __name__ == "__main__":
    sys.exit(main())
