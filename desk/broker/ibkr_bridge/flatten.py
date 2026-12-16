"""Flatten by hand (`python -m ibkr_bridge flatten --send`, or /flatten in Telegram): cancel every order the
bridge sent and close the shares each ticket holds, and only those. Never touches other positions.

By default today's tickets; with --all-sessions also tickets from earlier days that never finished. One
ticket that fails (IBKR does not confirm a cancel, say) never stops the others: it is named in the result
and in Telegram.
"""

from __future__ import annotations

from dataclasses import dataclass, field

from .close import close_ticket
from .cycle import error_kind
from .state import UNFINISHED


@dataclass
class Flattened:
    tickets: int = 0  # tickets looked at
    not_flattened: list[str] = field(default_factory=list)  # symbols left open, each said why

    def summary(self) -> str:
        done = self.tickets - len(self.not_flattened)
        left = f" NOT flattened: {', '.join(self.not_flattened)}. Check IBKR." if self.not_flattened else ""
        return f"Flattened {done} of {self.tickets} ticket(s).{left}"


def flatten_session(broker, state, settings, account, session, *, send, notify, why,
                    all_sessions=False) -> Flattened:
    mode = settings["mode"].upper()
    rows = [r for r in state.rows(None if all_sessions else session) if r["status"] in UNFINISHED]
    out = Flattened(len(rows))
    for row in rows:
        tid, symbol = row["ticket_id"], row["symbol"]
        print(f"flatten {symbol} ({tid}, {row['session']})")
        if not send:
            continue
        if row["session"] < session and row["own_shares"] is None:
            print(f"  {symbol}: the bridge cannot tell how many shares are this ticket's; close it in IBKR")
            notify(f"[{mode} IBKR] flatten {why}: {symbol} NOT flattened: the bridge cannot tell how many"
                   " shares are this ticket's. Close it in IBKR.")
            out.not_flattened.append(symbol)
            continue
        base = row["own_shares"] if row["session"] < session else 0.0
        try:
            closing = close_ticket(broker, tid, symbol, account, base=base)
        except Exception as e:  # noqa: BLE001  (one ticket's trouble must not stop the others)
            print(f"  {symbol}: ERROR {error_kind(e)}: {e}")
            try:
                state.log("error", f"flatten {why}: {error_kind(e)}: {e}", tid)
            except Exception:  # noqa: BLE001
                pass
            notify(f"[{mode} IBKR] flatten {why}: {symbol} NOT flattened ({e}). Its stop and target may be"
                   " partly cancelled. Check IBKR now.")
            out.not_flattened.append(symbol)
            continue
        print(f"  {closing.describe(symbol)}")
        if closing.status == "refused":
            state.log("mismatch", closing.describe(symbol), tid)
            notify(f"[{mode} IBKR] flatten {why}: {closing.describe(symbol)}")
            out.not_flattened.append(symbol)
            continue
        state.update(tid, status="flat", note=f"flattened {why}")
        notify(f"[{mode} IBKR] flattened {symbol} {why}: {closing.describe(symbol)}")
    return out
