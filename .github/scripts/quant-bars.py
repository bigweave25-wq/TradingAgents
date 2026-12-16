"""Keep the quant desk's daily bars current, fetching only what is new where it can (quant.yml).

  python3 .github/scripts/quant-bars.py <bars_dir> <request.json> [--full]

The layout and the download are bars-fetch.py's: <bars_dir>/daily/<SYM>.json and universe.json, split
and dividend adjusted. Because they are adjusted, a split or a dividend changes every earlier bar of
that stock. So:

- A full fetch (no bars yet, --full, or the newest bar more than FULL_AFTER_DAYS old) downloads every
  symbol from the request's start date with bars-fetch.py, and re-reads today's index members. The
  weekly `improve` run asks for one, so the history is rebuilt from scratch once a week.
- Otherwise only the last OVERLAP_DAYS calendar days are fetched. A symbol whose overlapping bars no
  longer match what is stored (a split or a dividend since the last fetch), or that has no stored bars,
  is fetched again from the start, so each stock's history stays consistent with itself.

If a full fetch fails but bars are already stored, it says so and updates them the short way instead.
Prints counts only, never the keys. Standard library only.
"""

import contextlib
import datetime as dt
import importlib.util
import io
import json
import os
import shutil
import sys

OVERLAP_DAYS = 10
FULL_AFTER_DAYS = 10
TOLERANCE = 1e-4  # relative: a dividend moves earlier prices by far more than float noise

_spec = importlib.util.spec_from_file_location("bars_fetch", os.path.join(os.path.dirname(__file__), "bars-fetch.py"))
bf = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(bf)


def rows_of(raw):
    by = {}
    for b in raw:
        d = bf.ny(b["t"]).strftime("%Y-%m-%d")
        by[d] = {"date": d, "open": b["o"], "high": b["h"], "low": b["l"], "close": b["c"], "volume": b["v"]}
    return [by[k] for k in sorted(by)]


def read_rows(path):
    try:
        with open(path) as f:
            return json.load(f)
    except (OSError, ValueError):
        return []


def same(a, b):
    return all(abs(a[k] - b[k]) <= TOLERANCE * max(abs(b[k]), 1e-9) for k in ("open", "close"))


def stored(bars_dir):
    d = os.path.join(bars_dir, "daily")
    if not os.path.isdir(d):
        return {}
    return {f[:-5]: os.path.join(d, f) for f in sorted(os.listdir(d)) if f.endswith(".json")}


def newest(bars_dir):
    """The newest stored session: SPY's last bar (the calendar the quant desk uses), else any symbol's."""
    have = stored(bars_dir)
    paths = [have["SPY"]] if "SPY" in have else list(have.values())
    return max((r[-1]["date"] for r in map(read_rows, paths) if r), default=None)


def full(bars_dir, request_path):
    tmp = bars_dir.rstrip("/") + ".new"
    shutil.rmtree(tmp, ignore_errors=True)
    with contextlib.redirect_stdout(io.StringIO()):  # bars-fetch.py prints a line per symbol
        bf.main(tmp, request_path)
    shutil.rmtree(bars_dir, ignore_errors=True)
    os.replace(tmp, bars_dir)
    print(f"bars: full fetch, {len(stored(bars_dir))} symbols, newest bar {newest(bars_dir)}")


def fetch_daily(symbols, start):
    out = {}
    for i in range(0, len(symbols), 20):
        for sym, raw in bf.fetch(symbols[i : i + 20], "1Day", start, "all").items():
            out[sym] = rows_of(raw)
    return out


def incremental(bars_dir, daily):
    have = stored(bars_dir)
    old = {s: read_rows(p) for s, p in have.items()}
    last = max((r[-1]["date"] for r in old.values() if r), default=None)
    symbols = sorted(set(have) | set(daily.get("symbols", [])))
    start = (dt.date.fromisoformat(last) - dt.timedelta(days=OVERLAP_DAYS)).isoformat()
    fresh = fetch_daily(symbols, start)
    again, updated = [], 0
    for sym in symbols:
        new = fresh.get(sym) or []
        if not new:
            continue
        prev = {r["date"]: r for r in old.get(sym) or []}
        overlap = [r for r in new if r["date"] in prev]
        if not prev or not overlap or not all(same(r, prev[r["date"]]) for r in overlap):
            again.append(sym)  # new to the folder, a gap, or adjusted since: fetch it whole
            continue
        merged = {**prev, **{r["date"]: r for r in new}}
        bf.write(os.path.join(bars_dir, "daily", f"{sym}.json"), [merged[k] for k in sorted(merged)])
        updated += 1
    for sym, rows in fetch_daily(again, daily["from"]).items():
        if rows:
            bf.write(os.path.join(bars_dir, "daily", f"{sym}.json"), rows)
    print(f"bars: short update from {start}, {updated} symbols extended, {len(again)} fetched whole again "
          f"(a split, a dividend or new), newest bar {newest(bars_dir)}")


def main(bars_dir, request_path, want_full=False):
    with open(request_path) as f:
        daily = json.load(f)["daily"]
    last = newest(bars_dir)
    stale = last is None or (dt.date.today() - dt.date.fromisoformat(last)).days > FULL_AFTER_DAYS
    if want_full or stale:
        try:
            full(bars_dir, request_path)
            return
        except (SystemExit, Exception) as error:  # noqa: BLE001 - any failure falls back when bars exist
            if last is None:
                raise
            print(f"::warning::The full bar fetch failed ({str(error)[:200]}); updating the stored bars instead.")
    incremental(bars_dir, daily)


if __name__ == "__main__":
    args = [a for a in sys.argv[1:] if a != "--full"]
    main(args[0], args[1], "--full" in sys.argv[1:])
