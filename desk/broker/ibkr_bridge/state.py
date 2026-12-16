"""The bridge's own ledger (desk/data/broker.db): which tickets it sent, and what became of each.

Every order the bridge sends carries the ticket id as its IBKR order reference, so a rerun never sends a
ticket twice, and the fills can always be traced back to the desk's idea.
"""

from __future__ import annotations

import sqlite3
from datetime import datetime, timezone
from pathlib import Path

SCHEMA = """
CREATE TABLE IF NOT EXISTS sent (
  ticket_id TEXT PRIMARY KEY, alert_id TEXT NOT NULL, symbol TEXT NOT NULL, session TEXT NOT NULL,
  account TEXT NOT NULL, mode TEXT NOT NULL, quantity INTEGER NOT NULL, notional REAL NOT NULL,
  -- sent | working | expired | flat | done | cancelled
  status TEXT NOT NULL, entry_avg REAL, exit_avg REAL, pnl REAL, note TEXT,
  body TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS events (
  at TEXT NOT NULL, ticket_id TEXT, kind TEXT NOT NULL, text TEXT NOT NULL
);
"""

OPEN = ("sent", "working")


def now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


class State:
    def __init__(self, path: str | Path):
        Path(path).parent.mkdir(parents=True, exist_ok=True)
        self.db = sqlite3.connect(str(path))
        self.db.row_factory = sqlite3.Row
        self.db.executescript(SCHEMA)

    def close(self) -> None:
        self.db.close()

    def was_sent(self, ticket_id: str) -> bool:
        return self.db.execute("SELECT 1 FROM sent WHERE ticket_id = ?", (ticket_id,)).fetchone() is not None

    def record_sent(self, t, account: str, mode: str, body: str) -> None:
        self.db.execute(
            "INSERT INTO sent (ticket_id, alert_id, symbol, session, account, mode, quantity, notional, status,"
            " body, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'sent', ?, ?, ?)",
            (t.id, t.alert_id, t.symbol, t.session, account, mode, t.quantity, t.quantity * t.far, body, now(), now()),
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

    def rows(self, session: str | None = None, open_only: bool = False) -> list[sqlite3.Row]:
        q = "SELECT * FROM sent WHERE (? IS NULL OR session = ?)"
        if open_only:
            q += " AND status IN ('sent', 'working')"
        return self.db.execute(q + " ORDER BY created_at", (session, session)).fetchall()

    def day_totals(self, session: str) -> tuple[int, float]:
        row = self.db.execute(
            "SELECT COUNT(*), COALESCE(SUM(notional), 0) FROM sent WHERE session = ?", (session,)
        ).fetchone()
        return int(row[0]), float(row[1])

    def log(self, kind: str, text: str, ticket_id: str | None = None) -> None:
        self.db.execute("INSERT INTO events VALUES (?, ?, ?, ?)", (now(), ticket_id, kind, text))
        self.db.commit()


def record_in_desk(desk_db: Path, alert_id: str, entry: float, exit_: float | None) -> None:
    """Writes the broker's fill into the desk's `my_fills`, the same row a Telegram fill reply writes."""
    if not desk_db.exists():
        return
    con = sqlite3.connect(str(desk_db))
    try:
        con.execute(
            "INSERT INTO my_fills (alert_id, entry, exit, created_at, updated_at) VALUES (?, ?, ?, ?, ?)"
            " ON CONFLICT (alert_id) DO UPDATE SET entry = excluded.entry, exit = excluded.exit,"
            " updated_at = excluded.updated_at",
            (alert_id, entry, exit_, now(), now()),
        )
        con.commit()
    except sqlite3.OperationalError:
        pass  # an old ledger without my_fills: nothing to record into
    finally:
        con.close()
