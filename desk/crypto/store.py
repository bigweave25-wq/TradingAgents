"""The one DuckDB file the desk's parts share: prices, funding, news, experiments and the paper account.

Times are the start of an hour, in milliseconds since 1970 (UTC), exactly as the exchange gives them.
"""

import hashlib
import json
from datetime import UTC, datetime
from pathlib import Path

import duckdb
import pandas as pd

HOUR = 3_600_000

SCHEMA = """
CREATE TABLE IF NOT EXISTS bars (
  exchange VARCHAR, symbol VARCHAR, ts BIGINT,
  open DOUBLE, high DOUBLE, low DOUBLE, close DOUBLE, volume DOUBLE,
  PRIMARY KEY (exchange, symbol, ts));
CREATE TABLE IF NOT EXISTS funding (
  exchange VARCHAR, symbol VARCHAR, ts BIGINT, rate DOUBLE,
  PRIMARY KEY (exchange, symbol, ts));
CREATE TABLE IF NOT EXISTS news (
  link VARCHAR PRIMARY KEY, source VARCHAR, title VARCHAR, published VARCHAR, first_seen BIGINT,
  score INTEGER, coins VARCHAR);
CREATE TABLE IF NOT EXISTS anomalies (
  symbol VARCHAR, ts BIGINT, kind VARCHAR, z DOUBLE, detail VARCHAR,
  PRIMARY KEY (symbol, ts, kind));
CREATE SEQUENCE IF NOT EXISTS experiment_ids;
CREATE TABLE IF NOT EXISTS experiments (
  id BIGINT PRIMARY KEY, run VARCHAR, created_at VARCHAR, idea VARCHAR, variant VARCHAR, params VARCHAR,
  data VARCHAR, code VARCHAR, status VARCHAR, metrics VARCHAR, verdict VARCHAR, reasons VARCHAR);
CREATE TABLE IF NOT EXISTS paper_state (key VARCHAR PRIMARY KEY, value VARCHAR);
CREATE TABLE IF NOT EXISTS paper_fills (
  idea VARCHAR, symbol VARCHAR, ts BIGINT, side VARCHAR, units DOUBLE, price DOUBLE, fee DOUBLE,
  PRIMARY KEY (idea, symbol, ts, side));
CREATE TABLE IF NOT EXISTS paper_refusals (idea VARCHAR, symbol VARCHAR, ts BIGINT, reason VARCHAR);
CREATE TABLE IF NOT EXISTS paper_equity (ts BIGINT PRIMARY KEY, equity DOUBLE, exposure DOUBLE);
"""


def now_iso() -> str:
    return datetime.now(UTC).isoformat(timespec="seconds")


class Store:
    def __init__(self, path: str | Path = ":memory:"):
        if str(path) != ":memory:":
            Path(path).parent.mkdir(parents=True, exist_ok=True)
        self.db = duckdb.connect(str(path))
        self.db.execute(SCHEMA)

    def one(self, sql: str, args: list | None = None) -> tuple | None:
        """The first row, reading the answer to its end: DuckDB refuses new work while one is half read."""
        rows = self.db.execute(sql, args or []).fetchall()
        return rows[0] if rows else None

    def save_bars(self, exchange: str, symbol: str, bars: pd.DataFrame) -> None:
        """Saves finished hours. An hour already stored is replaced, never doubled."""
        if bars.empty:
            return
        rows = bars[["ts", "open", "high", "low", "close", "volume"]].copy()
        rows.insert(0, "symbol", symbol)
        rows.insert(0, "exchange", exchange)
        self._upsert("bars", rows)

    def save_funding(self, exchange: str, symbol: str, rows: pd.DataFrame) -> None:
        if rows.empty:
            return
        out = rows[["ts", "rate"]].copy()
        out.insert(0, "symbol", symbol)
        out.insert(0, "exchange", exchange)
        self._upsert("funding", out)

    def _upsert(self, table: str, frame: pd.DataFrame) -> None:
        self.db.register("incoming", frame)
        self.db.execute(f"INSERT OR REPLACE INTO {table} SELECT * FROM incoming")
        self.db.unregister("incoming")

    def source(self, symbol: str) -> str | None:
        """The exchange a symbol's history comes from: the one with the most hours. Never a mixture."""
        row = self.one(
            "SELECT exchange FROM bars WHERE symbol = ? GROUP BY 1 ORDER BY count(*) DESC, 1 LIMIT 1", [symbol]
        )
        return row[0] if row else None

    def last_ts(self, exchange: str, symbol: str) -> int | None:
        return self.one(
            "SELECT max(ts) FROM bars WHERE exchange = ? AND symbol = ?", [exchange, symbol]
        )[0]

    def bars(self, symbol: str) -> pd.DataFrame:
        """One symbol's hours on an unbroken clock.

        An hour with no trade on the exchange repeats the last close and is marked real=False: nothing can
        be bought or sold in it.
        """
        exchange = self.source(symbol)
        raw = self.db.execute(
            "SELECT ts, open, high, low, close, volume FROM bars WHERE symbol = ? AND exchange = ? ORDER BY ts",
            [symbol, exchange],
        ).df()
        if raw.empty:
            return raw.assign(real=pd.Series(dtype=bool)).set_index("ts")
        raw = raw.set_index("ts")
        out = raw.reindex(range(int(raw.index[0]), int(raw.index[-1]) + HOUR, HOUR))
        out["real"] = out["close"].notna()
        out["close"] = out["close"].ffill()
        for col in ("open", "high", "low"):
            out[col] = out[col].fillna(out["close"])
        out["volume"] = out["volume"].fillna(0.0)
        out.index.name = "ts"
        return out

    def funding(self, symbol: str) -> pd.DataFrame:
        row = self.one(
            "SELECT exchange FROM funding WHERE symbol = ? GROUP BY 1 ORDER BY count(DISTINCT ts // 86400000) DESC LIMIT 1",
            [symbol],
        )
        if not row:
            return pd.DataFrame({"ts": [], "rate": []})
        return self.db.execute(
            "SELECT ts, rate FROM funding WHERE symbol = ? AND exchange = ? ORDER BY ts", [symbol, row[0]]
        ).df()

    def fingerprint(self) -> str:
        """A short code for the exact prices and funding on file: same code, same data."""
        rows = self.db.execute(
            "SELECT 'b', exchange, symbol, count(*), min(ts), max(ts), sum(CAST(round(close * 1e8) AS HUGEINT)) "
            "FROM bars GROUP BY ALL UNION ALL "
            "SELECT 'f', exchange, symbol, count(*), min(ts), max(ts), sum(CAST(round(rate * 1e12) AS HUGEINT)) "
            "FROM funding GROUP BY ALL ORDER BY ALL"
        ).fetchall()
        return hashlib.sha256(repr(rows).encode()).hexdigest()[:12]

    # The experiment log. A test is written down before it runs, so one that fails or crashes still counts.

    def plan(self, run: str, idea: str, variant: str, params: dict, data: str, code: str) -> int:
        new_id = self.one("SELECT nextval('experiment_ids')")[0]
        self.db.execute(
            "INSERT INTO experiments VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'planned', NULL, NULL, NULL)",
            [new_id, run, now_iso(), idea, variant, json.dumps(params, sort_keys=True), data, code],
        )
        return new_id

    def finish(self, exp: int, status: str, metrics: dict, verdict: str = "", reasons: list[str] | None = None) -> None:
        self.db.execute(
            "UPDATE experiments SET status = ?, metrics = ?, verdict = ?, reasons = ? WHERE id = ?",
            [status, json.dumps(metrics, sort_keys=True), verdict, json.dumps(reasons or []), exp],
        )

    def tries(self) -> int:
        """How many different ideas and settings were ever tried, whatever came of them."""
        return self.one("SELECT count(DISTINCT (idea, params)) FROM experiments")[0]

    def experiments(self, run: str | None = None) -> list[dict]:
        where, args = ("WHERE run = ?", [run]) if run else ("", [])
        rows = self.db.execute(f"SELECT * FROM experiments {where} ORDER BY id", args).df().to_dict("records")
        for r in rows:
            for key in ("params", "metrics", "reasons"):
                r[key] = json.loads(r[key]) if isinstance(r[key], str) else None
        return rows
