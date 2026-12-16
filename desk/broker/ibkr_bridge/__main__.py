"""python -m ibkr_bridge <command> [--send]

  check     connect, show the account, cash, positions and open orders, and say whether it may trade
  tickets   today's desk tickets and what the bridge would send (no connection needed)
  cycle     one pass: send new tickets, watch sent ones, flatten at the out-by time
  run       cycle every --every seconds until the last ticket's out-by time has passed
  flatten   now: cancel every order the bridge sent today and close the shares it holds
  status    what the bridge has sent, from its own ledger
  report    the go-live scorecard: trades, R, P&L, entry slippage, and whether every day ended flat

Nothing is sent to IBKR without --send. Without it the bridge connects read-only and prints what it would do.
"""

from __future__ import annotations

import argparse
import sys
from datetime import datetime, timedelta, timezone

import json

from .cycle import NY, hhmm, run_cycle, tally
from .orders import brackets_for, describe
from .safety import Refusal, choose_account, paper_record_problems, ticket_problems
from .settings import load_settings
from .state import State
from .tickets import desk_kill_switch, load_from_desk, load_from_json


def _tickets(settings, session):
    src = settings.path("tickets_json")
    return load_from_json(src, session) if src else load_from_desk(settings.path("desk_db"), session)


def _kill(settings) -> bool:
    return desk_kill_switch(settings.path("desk_db")) or (settings.root / "STOP").exists()


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(prog="ibkr_bridge", description=__doc__, formatter_class=argparse.RawTextHelpFormatter)
    ap.add_argument("command", choices=["check", "tickets", "cycle", "run", "flatten", "status", "report"])
    ap.add_argument("--send", action="store_true", help="actually send orders to IBKR (default: dry run)")
    ap.add_argument("--settings", default=None, help="settings file (default: desk/broker/settings.json)")
    ap.add_argument("--every", type=int, default=60, help="seconds between cycles for `run` (default 60)")
    args = ap.parse_args(argv)

    settings = load_settings(args.settings)
    now = datetime.now(timezone.utc)
    session = now.astimezone(NY).date().isoformat()
    banner = f"IBKR bridge, {settings['mode'].upper()} mode, {'SENDING ORDERS' if args.send else 'dry run'}"
    print(banner)

    if args.command == "report":
        from .report import report_text

        state = State(settings.path("state_db"))
        print(report_text(state.rows()))
        return 0

    if args.command == "status":
        state = State(settings.path("state_db"))
        rows = state.rows()
        for r in rows:
            pnl = "" if r["pnl"] is None else f" P&L ${r['pnl']:,.2f}"
            print(f"{r['session']} {r['symbol']:6} {r['status']:8} {r['quantity']} sh{pnl}  {r['note'] or ''}")
        if not rows:
            print("Nothing sent yet.")
        return 0

    tickets, problems = _tickets(settings, session)
    for p in problems:
        print(f"note: {p}")

    if args.command == "tickets":
        state = State(settings.path("state_db"))
        count, notional = state.day_totals(session)
        if not tickets:
            print(f"No tickets for {session}.")
        for t in tickets:
            print(describe(t, brackets_for(t)))
            why = ticket_problems(t, settings, session=session, tickets_sent_today=count, notional_sent_today=notional)
            print("  -> " + ("already sent" if state.was_sent(t.id) else ("SKIP: " + "; ".join(why) if why else "would send")))
        return 0

    from .ib import IbBroker  # imported here so `tickets` and `status` work without ib_async installed
    from .notify import telegram

    try:
        broker = IbBroker(settings["host"], settings["port"], settings["client_id"], readonly=not args.send)
    except Exception as e:  # noqa: BLE001
        print(f"Could not connect to TWS/IB Gateway at {settings['host']}:{settings['port']}: {e}")
        print("Is TWS running and logged in, with the API enabled on that port? See desk/broker/README.md.")
        return 2
    try:
        account = choose_account(settings, broker.managed_accounts())
    except Refusal as e:
        print(f"REFUSED: {e}")
        broker.close_connection()
        return 3

    state = State(settings.path("state_db"))
    # Only the commands that open trades are locked: check and flatten always work, so a live position can
    # always be closed.
    if settings.live and args.command in ("cycle", "run"):
        problems = paper_record_problems(state.rows(), settings["live"]["min_paper_sessions"])
        if problems:
            print("REFUSED: live trading is locked: " + "; ".join(problems))
            state.close()
            broker.close_connection()
            return 3
    notify = telegram(settings.root.parent.parent / ".env") if settings["telegram"] and args.send else (lambda _t: None)
    try:
        if args.command == "check":
            print(f"Account {account}: allowed in {settings['mode']} mode.")
            for k, v in sorted(broker.summary(account).items()):
                print(f"  {k}: {v}")
            print("Positions: " + (", ".join(broker.positions_text(account)) or "none"))
            print("Open orders: " + (", ".join(broker.open_orders_text()) or "none"))
            print(f"Kill switch: {'ON' if _kill(settings) else 'off'}. Tickets for {session}: {len(tickets)}.")
            return 0

        if args.command == "flatten":
            n = 0
            for row in state.rows(session):
                if row["status"] in ("done", "expired", "cancelled"):
                    continue
                n += 1
                print(f"flatten {row['symbol']} ({row['ticket_id']})")
                if args.send:
                    broker.cancel(row["ticket_id"], entries_only=False)
                    held = broker.position(row["symbol"], account)
                    long = json.loads(row["body"]).get("action") == "buy"
                    net = tally(broker.fills(row["ticket_id"]), long).net
                    qty = int(min(abs(net), abs(held))) if held and (held > 0) == long else 0
                    if qty:
                        broker.close(row["ticket_id"], row["symbol"], "SELL" if long else "BUY", qty, account)
                    state.update(row["ticket_id"], status="flat", note="flattened by hand")
                    notify(f"[{settings['mode'].upper()} IBKR] flattened {row['symbol']} by hand")
            print(f"{n} ticket(s) {'flattened' if args.send else 'would be flattened (dry run)'}.")
            return 0

        def one_pass() -> None:
            if not broker.ensure_connected():
                print("Lost the connection to TWS/IB Gateway and could not reconnect; trying again next pass."
                      " Stops and targets are still held at IBKR.")
                return
            stamp = datetime.now(timezone.utc)
            for line in run_cycle(broker, state, settings, tickets, account, stamp,
                                  send=args.send, kill=_kill(settings), notify=notify):
                print(f"{stamp.astimezone(NY):%H:%M:%S} ET  {line}")

        if args.command == "cycle":
            one_pass()
            return 0

        # run: loop until every ticket's out-by time (desk zone) has passed and nothing is left open.
        from zoneinfo import ZoneInfo
        desk_tz = ZoneInfo(settings.desk_timezone())
        last = max((t.out_by for t in tickets), default=settings["times"]["no_new_entries_after"])
        while True:
            tickets[:], _ = _tickets(settings, session)
            one_pass()
            local = datetime.now(timezone.utc).astimezone(desk_tz)
            hard_stop = (datetime.combine(local.date(), hhmm(last)) + timedelta(minutes=30)).time()
            if local.time() > hard_stop:
                print("30 minutes past the out-by time: stopping. Check `status` and TWS for anything left open.")
                return 1
            if f"{local:%H:%M}" > last and not state.rows(session, open_only=True) and not any(
                r["status"] == "flat" for r in state.rows(session)
            ):
                print("Past the out-by time and flat. Done for today.")
                return 0
            broker.ib.sleep(args.every)
    finally:
        state.close()
        broker.close_connection()


if __name__ == "__main__":
    sys.exit(main())
