"""Tests for the pure parts of edgar_catalysts.py. Run: python -m unittest desk/tools/test_edgar_catalysts.py"""

import sqlite3
import sys
import tempfile
import unittest
from datetime import date
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from edgar_catalysts import desk_symbols, estimate_next_earnings, insider_summary  # noqa: E402


class Catalysts(unittest.TestCase):
    def test_quarterly_pattern(self):
        past = [date(2026, 1, 29), date(2026, 4, 30), date(2026, 7, 30), date(2026, 10, 29)]
        est = estimate_next_earnings(past, date(2026, 12, 14))
        self.assertEqual(est["date"], "2027-01-28")
        self.assertIn("4 past 8-K item 2.02 filings", est["basis"])

    def test_no_pattern(self):
        self.assertIsNone(estimate_next_earnings([date(2026, 1, 1), date(2026, 4, 1)], date(2026, 6, 1)))
        irregular = [date(2026, 1, 1), date(2026, 1, 20), date(2026, 2, 10), date(2026, 3, 1)]
        self.assertIsNone(estimate_next_earnings(irregular, date(2026, 6, 1)))

    def test_insiders_count_only_open_market_trades(self):
        s = insider_summary([("P", 1000, 10.0), ("S", 500, 12.0), ("M", 9999, 1.0), ("F", 100, 10.0)])
        self.assertEqual(s, {"buys": 1, "sells": 1, "netDollars": 4000.0})

    def test_symbols_from_watchlist_and_recent_plans(self):
        with tempfile.TemporaryDirectory() as d:
            db = Path(d) / "desk.db"
            con = sqlite3.connect(db)
            con.execute("CREATE TABLE proposals (symbol TEXT, based_on TEXT, score REAL)")
            con.executemany(
                "INSERT INTO proposals VALUES (?, ?, ?)",
                [("NVDA", "2026-12-11", 2), ("ZZZ", "2026-12-11", 5), ("OLD", "2026-11-01", 9), ("BTC/USD", "2026-12-11", 9)],
            )
            con.commit()
            con.close()
            self.assertEqual(desk_symbols(db, ["AAPL", "NVDA"], date(2026, 12, 14)), ["AAPL", "NVDA", "ZZZ"])


if __name__ == "__main__":
    unittest.main()
