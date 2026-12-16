"""The bridge's own ledger (desk/data/broker.db): which tickets it sent, and what became of each.

A ticket is written here ("sending") before its first order goes out, and every order carries the ticket id
as its IBKR order reference. Before sending, the bridge also asks IBKR for orders and fills under that
reference, so neither a crash mid-send nor a lost broker.db leads to a second send.
"""

from __future__ import annotations

import json
import sqlite3
import time
from datetime import datetime, timezone
from pathlib import Path

SCHEMA = """
CREATE TABLE IF NOT EXISTS sent (
  ticket_id TEXT PRIMARY KEY, alert_id TEXT NOT NULL, symbol TEXT NOT NULL, session TEXT NOT NULL,
  account TEXT NOT NULL, mode TEXT NOT NULL, quantity INTEGER NOT NULL, notional REAL NOT NULL,
  -- sending (written before the first order goes out) | sent | working | expired | flat | done
  -- | cancelled | rejected | skipped (never reached IBKR)
  status TEXT NOT NULL, entry_avg REAL, exit_avg REAL, pnl REAL, note TEXT,
  body TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS events (
  at TEXT NOT NULL, ticket_id TEXT, kind TEXT NOT NULL, text TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
"""

# Columns added after the first version; an older broker.db gets them on open.
ADDED_COLUMNS = {
    # The ticket's own shares from its own fills, signed (+ long, - short), as of its last pass.
    "own_shares": "REAL",
    # How many times the out-by close was sent.
    "close_tries": "INTEGER NOT NULL DEFAULT 0",
    # How a finished trade got out: "close", "stop", "target", comma-joined (see model.exit_kinds).
    "exits": "TEXT",
    # 1 once the kill switch cancelled this ticket's unfilled entries, so it is done once, not every pass.
    "killed": "INTEGER NOT NULL DEFAULT 0",
    # Shares that filled on entry (the R of a part-filled trade is scaled to these).
    "filled": "REAL",
}

# Columns added to the events table after the first version.
ADDED_EVENT_COLUMNS = {
    # "paper" or "live": the mode the bridge ran in when it logged the event (blank on older rows).
    "mode": "TEXT",
}

OPEN = ("sent", "working")
# Rows the bridge still has to finish: orders may be live or shares held.
UNFINISHED = ("sending", "sent", "working", "flat")
# Finished rows that can still be woken by a late fill on the same day.
SETTLED = ("done", "expired", "cancelled", "rejected")


def now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def open_state(settings, *, paper: bool = False) -> "State":
    """The ledger for the settings' mode (live keeps its own file, see Settings.state_path), or with `paper`
    the paper ledger, which the live unlock reads."""
    if paper:
        return State(settings.path("state_db"), mode="paper")
    return State(settings.state_path(), mode=settings["mode"])


class State:
    def __init__(self, path: str | Path, mode: str | None = None):
        Path(path).parent.mkdir(parents=True, exist_ok=True)
        # The mode written with each event, so a check can count one mode's events only.
        self.mode = mode
        self.db = sqlite3.connect(str(path))
        self.db.row_factory = sqlite3.Row
        self.db.executescript(SCHEMA)
        for table, added in (("sent", ADDED_COLUMNS), ("events", ADDED_EVENT_COLUMNS)):
            have = {r[1] for r in self.db.execute(f"PRAGMA table_info({table})")}
            for name, kind in added.items():
                if name not in have:
                    self.db.execute(f"ALTER TABLE {table} ADD COLUMN {name} {kind}")
        self.db.commit()

    def close(self) -> None:
        self.db.close()

    def was_sent(self, ticket_id: str) -> bool:
        return self.db.execute("SELECT 1 FROM sent WHERE ticket_id = ?", (ticket_id,)).fetchone() is not None

    def record_sent(self, t, account: str, mode: str, body: str, note: str | None = None) -> None:
        self._insert(t, account, mode, body, "sent", note)

    def record_sending(self, t, account: str, mode: str, body: str) -> None:
        """Written before the first order goes out, so a crash mid-send can never lead to a second send."""
        self._insert(t, account, mode, body, "sending", None)

    def record_skipped(self, t, account: str, mode: str, note: str) -> None:
        """A ticket that never reached IBKR (an unknown stock): kept so it is not tried again every pass."""
        self._insert(t, account, mode, json.dumps(t.raw), "skipped", note)

    def _insert(self, t, account: str, mode: str, body: str, status: str, note: str | None) -> None:
        self.db.execute(
            "INSERT INTO sent (ticket_id, alert_id, symbol, session, account, mode, quantity, notional, status,"
            " note, body, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (t.id, t.alert_id, t.symbol, t.session, account, mode, t.quantity, t.quantity * t.far, status, note,
             body, now(), now()),
        )
        self.db.commit()

    def update(self, ticket_id: str, **fields) -> None:
        if not fields:
            return
        cols = ", ".join(f"{k} = ?" for k in fields)
        self.db.execute(
            f"UPDATE sent SET {cols}, updated_at = ? WHERE ticket_id = ?", (*fields.values(), now(), ticket_id)
        )
        self.db.commit()

    def rows(
        self, session: str | None = None, open_only: bool = False, unfinished: bool = False, watched: bool = False
    ) -> list[sqlite3.Row]:
        """The ledger's rows, oldest first. `watched`: every row a pass looks at (all but skipped)."""
        q = "SELECT * FROM sent WHERE (? IS NULL OR session = ?)"
        statuses = OPEN if open_only else UNFINISHED if unfinished else UNFINISHED + SETTLED if watched else None
        if statuses:
            q += f" AND status IN ({', '.join('?' * len(statuses))})"
        return self.db.execute(q + " ORDER BY created_at", (session, session, *(statuses or ()))).fetchall()

    def day_totals(self, session: str, mode: str | None = None, account: str | None = None) -> tuple[int, float]:
        """Tickets and entry dollars sent in `session`; with `mode` and `account`, only that mode's and that
        account's, so one account's sends never count against another's caps."""
        row = self.db.execute(
            "SELECT COUNT(*), COALESCE(SUM(notional), 0) FROM sent WHERE session = ? AND status != 'skipped'"
            " AND (? IS NULL OR mode = ?) AND (? IS NULL OR account = ?)",
            (session, mode, mode, account, account),
        ).fetchone()
        return int(row[0]), float(row[1])

    def row(self, ticket_id: str) -> sqlite3.Row | None:
        return self.db.execute("SELECT * FROM sent WHERE ticket_id = ?", (ticket_id,)).fetchone()

    def earlier_unfinished(self, session: str) -> list[sqlite3.Row]:
        """Rows from earlier days that never finished (the bridge stopped, or held a trade overnight)."""
        q = f"SELECT * FROM sent WHERE session < ? AND status IN ({', '.join('?' * len(UNFINISHED))}) ORDER BY created_at"
        return self.db.execute(q, (session, *UNFINISHED)).fetchall()

    def first_value(self, key: str, value: float) -> float:
        """The first value stored under `key` (storing `value` if there is none yet), e.g. the day's opening
        net liquidation, so a restart mid-day still measures from the morning."""
        self.db.execute("INSERT OR IGNORE INTO kv VALUES (?, ?)", (key, repr(float(value))))
        self.db.commit()
        return float(self.db.execute("SELECT value FROM kv WHERE key = ?", (key,)).fetchone()[0])

    def stored_value(self, key: str) -> float | None:
        row = self.db.execute("SELECT value FROM kv WHERE key = ?", (key,)).fetchone()
        return None if row is None else float(row[0])

    def high_value(self, key: str, value: float) -> float:
        """The highest value seen under `key`, raised to `value` if `value` is higher (stored)."""
        high = max(self.stored_value(key) or float(value), float(value))
        self.db.execute("INSERT OR REPLACE INTO kv VALUES (?, ?)", (key, repr(high)))
        self.db.commit()
        return high

    def forget(self, key: str) -> None:
        self.db.execute("DELETE FROM kv WHERE key = ?", (key,))
        self.db.commit()

    def forget_prefix(self, prefix: str) -> int:
        """Drop every kv entry whose key starts with `prefix`; returns how many went."""
        cur = self.db.execute("DELETE FROM kv WHERE substr(key, 1, ?) = ?", (len(prefix), prefix))
        self.db.commit()
        return cur.rowcount

    def orders_sent_since(self, since: str) -> int:
        """Order legs the bridge sent to IBKR since `since` (UTC, ISO): each "sent" event lists its legs."""
        rows = self.db.execute("SELECT text FROM events WHERE kind = 'sent' AND at >= ?", (since,)).fetchall()
        return sum(len(r[0].split("; ")) for r in rows if r[0])

    def mismatch_times(self, mode: str | None = None) -> list[str]:
        """When each mismatch between IBKR and this ledger was found (UTC, ISO). With `mode`, only that mode's,
        plus older events logged before the mode was recorded (counted, to be safe)."""
        q = "SELECT at FROM events WHERE kind = 'mismatch' AND (? IS NULL OR mode = ? OR mode IS NULL) ORDER BY at"
        return [r[0] for r in self.db.execute(q, (mode, mode))]

    def log(self, kind: str, text: str, ticket_id: str | None = None) -> None:
        self.db.execute("INSERT INTO events (at, ticket_id, kind, text, mode) VALUES (?, ?, ?, ?, ?)",
                        (now(), ticket_id, kind, text, self.mode))
        self.db.commit()


def record_in_desk(desk_db: Path, alert_id: str, entry: float, exit_: float | None, source: str | None = None,
                   *, tries: int = 3, pause: float = 2.0) -> None:
    """Writes the broker's fill into the desk's `my_fills`, the same row a Telegram fill reply writes.
    `source` ("ibkr-paper" or "ibkr-live") goes in the `source` column when the desk's ledger has one.
    A busy ledger is waited for and tried again; an old ledger without `my_fills` is left alone; any other
    error is raised, so the pass reports it."""
    if not desk_db.exists():
        return
    for attempt in range(1, tries + 1):
        try:
            _write_fill(desk_db, alert_id, entry, exit_, source)
            return
        except sqlite3.OperationalError as e:
            if "no such table: my_fills" in str(e):
                return
            if "locked" not in str(e) or attempt == tries:
                raise
            time.sleep(pause)


def _write_fill(desk_db: Path, alert_id: str, entry: float, exit_: float | None, source: str | None) -> None:
    con = sqlite3.connect(str(desk_db), timeout=10)
    try:
        cols = {r[1] for r in con.execute("PRAGMA table_info(my_fills)")}
        if not cols:
            raise sqlite3.OperationalError("no such table: my_fills")
        names, values = ["alert_id", "entry", "exit", "created_at", "updated_at"], [alert_id, entry, exit_, now(), now()]
        if "source" in cols and source:
            names.append("source")
            values.append(source)
        updates = ", ".join(f"{c} = excluded.{c}" for c in names if c not in ("alert_id", "created_at"))
        con.execute(
            f"INSERT INTO my_fills ({', '.join(names)}) VALUES ({', '.join('?' * len(names))})"
            f" ON CONFLICT (alert_id) DO UPDATE SET {updates}",
            values,
        )
        con.commit()
    finally:
        con.close()
