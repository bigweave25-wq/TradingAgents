"""Catalysts from SEC filings, read with edgartools (MIT, https://github.com/dgunning/edgartools).

For the watch list and every stock the desk planned in the last few days, it writes
desk/data/catalysts.json with:

- insiders: open-market buys and sells by officers, directors and 10% owners in the last 30 days,
  from Form 4 transaction codes P (purchase) and S (sale). Grants, option exercises and tax
  withholding are left out: they say little about what insiders think of the price.
- nextEarnings: an estimate of the next earnings date from the company's past 8-K filings with item
  2.02 (results of operations), used only when the Alpha Vantage calendar has nothing for the stock.

Read-only: it fetches public filings from the SEC and writes one file. The SEC asks every client to
identify itself, so it needs SEC_CONTACT_EMAIL, the same secret the desk's filings line uses. Without
it the script says so and writes nothing.

Run: python desk/tools/edgar_catalysts.py [--db desk/data/desk.db] [--out desk/data/catalysts.json]
"""

from __future__ import annotations

import argparse
import json
import os
import sqlite3
import statistics
import sys
from datetime import date, timedelta
from pathlib import Path

DESK = Path(__file__).resolve().parent.parent
MAX_SYMBOLS = 60
INSIDER_DAYS = 30
RECENT_PLANS_DAYS = 5
# A quarterly reporter's gaps run about 91 days; anything outside this is not a pattern to trust.
MIN_GAP, MAX_GAP = 70, 120


def estimate_next_earnings(dates: list[date], today: date) -> dict | None:
    """The next earnings date from past item 2.02 filing dates: the last one plus the median gap."""
    past = sorted({d for d in dates if d <= today})[-8:]
    if len(past) < 3:
        return None
    gaps = [(b - a).days for a, b in zip(past, past[1:])]
    gap = statistics.median(gaps)
    if not MIN_GAP <= gap <= MAX_GAP:
        return None
    nxt = past[-1] + timedelta(days=round(gap))
    while nxt < today - timedelta(days=7):
        nxt += timedelta(days=round(gap))
    return {"date": nxt.isoformat(), "basis": f"{len(past)} past 8-K item 2.02 filings, every {round(gap)} days"}


def insider_summary(trades: list[tuple[str, float, float]]) -> dict:
    """Net open-market insider dollars from (code, shares, price) rows; P buys, S sells, others ignored."""
    buys = sells = 0
    bought = sold = 0.0
    for code, shares, price in trades:
        value = abs(shares) * price if shares and price else 0.0
        if code == "P":
            buys += 1
            bought += value
        elif code == "S":
            sells += 1
            sold += value
    return {"buys": buys, "sells": sells, "netDollars": round(bought - sold, 2)}


def desk_symbols(db: Path, watchlist: list[str], today: date) -> list[str]:
    symbols = list(dict.fromkeys(watchlist))
    if db.exists():
        since = (today - timedelta(days=RECENT_PLANS_DAYS)).isoformat()
        with sqlite3.connect(f"file:{db}?mode=ro", uri=True) as con:
            rows = con.execute(
                "SELECT symbol, MAX(score) FROM proposals WHERE based_on >= ? GROUP BY symbol ORDER BY 2 DESC",
                (since,),
            ).fetchall()
        symbols += [s for (s, _) in rows if s not in symbols]
    # ETFs, crypto pairs and futures stand-ins file no Form 4s or earnings 8-Ks.
    return [s for s in symbols if s.isalpha() and s.isupper() and len(s) <= 5][:MAX_SYMBOLS]


def read_symbol(symbol: str, today: date) -> dict:
    from edgar import Company  # imported here so the pure functions above test without it

    company = Company(symbol)
    since = (today - timedelta(days=INSIDER_DAYS)).isoformat()
    trades: list[tuple[str, float, float]] = []
    for filing in company.get_filings(form="4", filing_date=f"{since}:"):
        form4 = filing.obj()
        market = getattr(form4, "market_trades", None)
        if market is None or market.empty:
            continue
        for _, row in market.iterrows():
            try:
                trades.append((str(row["Code"]), float(row["Shares"] or 0), float(row["Price"] or 0)))
            except (TypeError, ValueError):
                continue
    results = [
        f.filing_date if isinstance(f.filing_date, date) else date.fromisoformat(str(f.filing_date)[:10])
        for f in company.get_filings(form="8-K").head(60)
        if "2.02" in str(getattr(f, "items", "") or "")
    ]
    out = {"insiders": insider_summary(trades)}
    est = estimate_next_earnings(results, today)
    if est:
        out["nextEarnings"] = est
    return out


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--db", default=str(DESK / "data" / "desk.db"))
    parser.add_argument("--out", default=str(DESK / "data" / "catalysts.json"))
    parser.add_argument("--config", default=str(DESK / "config" / "desk.json"))
    args = parser.parse_args()

    email = os.environ.get("SEC_CONTACT_EMAIL", "").strip()
    if not email:
        print("No SEC_CONTACT_EMAIL, so no SEC catalysts this run.")
        return 0
    from edgar import set_identity

    set_identity(email)
    today = date.today()
    watchlist = json.loads(Path(args.config).read_text()).get("watchlist", [])
    symbols = desk_symbols(Path(args.db), watchlist, today)
    found: dict[str, dict] = {}
    errors = 0
    for symbol in symbols:
        try:
            found[symbol] = read_symbol(symbol, today)
        except Exception as error:  # one bad symbol never stops the rest
            errors += 1
            print(f"  {symbol}: {type(error).__name__}", file=sys.stderr)
    Path(args.out).parent.mkdir(parents=True, exist_ok=True)
    Path(args.out).write_text(json.dumps({"asOf": today.isoformat(), "symbols": found}, indent=1) + "\n")
    print(f"SEC catalysts: {len(found)} stocks read, {errors} skipped.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
