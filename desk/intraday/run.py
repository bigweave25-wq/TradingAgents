"""Runs the intraday research and prints aggregates. Research only: reads market data, never trades.

Steps: (1) daily bars for the universe, (2) every stock-day that gapped up at least MIN_GAP percent
(known at the 09:30 open), (3) that day's 1-minute bars for those candidates only, (4) every idea on every
candidate day, (5) aggregates. Bars live in memory for one batch and are never written to disk.
Settings come from environment variables (see below); the keys from ALPACA_API_KEY_ID / ALPACA_API_SECRET_KEY.
"""

from __future__ import annotations

import os
import random
import re
import sys
from datetime import date, timedelta
from pathlib import Path

import numpy as np

from . import report
from .alpaca import Client, DataError, session_window
from .strategies import CONFIGS, Costs, make_day, run_config

HERE = Path(__file__).parent
BATCH_DAYS = 20  # symbols per minute-bar request: 20 x 390 bars stays under the 10,000 bar page


def env_date(name: str, default: str) -> str:
    v = os.environ.get(name, "") or default
    if not re.fullmatch(r"\d{4}-\d{2}-\d{2}", v):
        raise SystemExit(f"{name} must be YYYY-MM-DD")
    date.fromisoformat(v)
    return v


def env_num(name: str, default: float, lo: float, hi: float) -> float:
    try:
        v = float(os.environ.get(name, "") or default)
    except ValueError:
        raise SystemExit(f"{name} must be a number") from None
    if not lo <= v <= hi:
        raise SystemExit(f"{name} must be between {lo} and {hi}")
    return v


def daily_context(rows: list[dict], start: str, end: str, min_gap: float) -> list[dict]:
    """Gap-up days of one stock in [start, end]: what is known at the open, from daily bars up to the day before."""
    if len(rows) < 100:
        return []
    d = [r["t"][:10] for r in rows]
    o = np.array([r["o"] for r in rows], dtype=float)
    c = np.array([r["c"] for r in rows], dtype=float)
    v = np.array([r["v"] for r in rows], dtype=float)
    out = []
    for i in range(64, len(rows)):
        if not (start <= d[i] <= end):
            continue
        pc = c[i - 1]
        if pc < 5 or pc <= 0:
            continue
        gap = (o[i] / pc - 1) * 100
        adv = float(v[i - 20 : i].mean())
        if gap < min_gap or adv * pc < 5e6:
            continue
        td = bool(pc > c[i - 5 : i].mean() and pc > c[i - 21 : i].mean() and pc > c[i - 63 : i].mean())
        out.append(dict(date=d[i], gap=gap, adv=adv, price=pc, td=td))
    return out


def minutes_after_open(t: str, sh: int, sm: int) -> int:
    return int(t[11:13]) * 60 + int(t[14:16]) - (sh * 60 + sm)


def main(client: Client | None = None, symbols: list[str] | None = None) -> str:
    start = env_date("INTRADAY_START", "2024-01-01")
    end = env_date("INTRADAY_END", (date.today() - timedelta(days=1)).isoformat())
    split = env_date("INTRADAY_SPLIT", "2025-07-01")
    feed = os.environ.get("INTRADAY_FEED", "") or "sip"
    min_gap = env_num("INTRADAY_MIN_GAP", 3.0, 1.0, 50.0)
    max_days = int(env_num("INTRADAY_MAX_DAYS", 6000, 50, 100000))
    rv_min = env_num("INTRADAY_RV5_MIN", 10.0, 1.0, 100.0)
    max_symbols = int(env_num("INTRADAY_MAX_SYMBOLS", 100000, 10, 100000))
    client = client or Client.from_env(feed)
    syms = symbols or [s.strip() for s in (HERE / "universe.txt").read_text().split() if re.fullmatch(r"[A-Z]{1,5}", s.strip())]
    syms = syms[:max_symbols]
    costs = Costs()

    warm = (date.fromisoformat(start) - timedelta(days=150)).isoformat()
    cands: list[tuple[str, str, dict]] = []
    got = 0
    for i in range(0, len(syms), 200):
        batch = syms[i : i + 200]
        data = client.bars(batch, "1Day", warm + "T00:00:00Z", end + "T23:59:59Z")
        for s, rows in data.items():
            got += 1
            for ctx in daily_context(rows, start, end, min_gap):
                cands.append((ctx["date"], s, ctx))
        print(f"daily bars: {min(i + 200, len(syms))}/{len(syms)} symbols, {len(cands)} gap-up days so far", flush=True)
    total_cands = len(cands)
    if total_cands > max_days:
        random.Random(7).shuffle(cands)
        cands = cands[:max_days]
    cands.sort(key=lambda x: x[0])

    by_date: dict[str, list[tuple[str, dict]]] = {}
    for d, s, ctx in cands:
        by_date.setdefault(d, []).append((s, ctx))
    split_ord = date.fromisoformat(split).toordinal()
    trades: list[tuple] = []
    evaluated = skipped = 0
    rv_all: list[float] = []
    sip_n = td_n = 0
    done = 0
    for d, items in sorted(by_date.items()):
        a, b = session_window(d)
        sh, sm = int(a[11:13]), int(a[14:16])
        dd = date.fromisoformat(d)
        ordinal, month = dd.toordinal(), dd.year * 12 + dd.month
        for j in range(0, len(items), BATCH_DAYS):
            part = items[j : j + BATCH_DAYS]
            data = client.bars([s for s, _ in part], "1Min", a, b)
            for s, ctx in part:
                day = make_day(data.get(s, []), lambda t: minutes_after_open(t, sh, sm))
                if day is None:
                    skipped += 1
                    continue
                evaluated += 1
                rv5 = day.first_volume(5) / (ctx["adv"] / 78.0) if ctx["adv"] > 0 else 0.0
                sip = rv5 >= rv_min
                rv_all.append(rv5)
                sip_n += sip
                td_n += ctx["td"]
                gapb = 0 if ctx["gap"] < 4 else (1 if ctx["gap"] < 10 else 2)
                for cid, cfg in CONFIGS:
                    r = run_config(cfg, day, ctx["gap"], sip, ctx["price"], costs)
                    if r is not None:
                        trades.append((cid, ordinal, month, r["R"], r["pct"], sip, ctx["td"], gapb))
            done += len(part)
        if (len(by_date) > 20) and done % 200 < BATCH_DAYS:
            print(f"minute bars: {done}/{len(cands)} candidate days", flush=True)

    note = " (the plan refused the consolidated feed, so IEX only: volumes are a few percent of the real ones)" if client.fell_back else ""
    header = "\n".join(
        [
            "INTRADAY RESEARCH (long only, research only, no orders)",
            f"period {start} to {end}; dev/held split at {split}; data feed {client.feed}{note}",
            f"universe {len(syms)} symbols ({got} with daily bars); gap-up days of at least {min_gap:g}% with $5+ price and $5M+ a day: {total_cands}"
            + (f", a seeded sample of {len(cands)} was run" if total_cands > max_days else ""),
            f"days evaluated {evaluated}, without usable minute bars {skipped}; median first-5-minute volume vs a normal 5 minutes: {np.median(rv_all) if rv_all else 0:.1f}x; "
            f"stock-in-play threshold {rv_min:g}x passes {100 * sip_n / max(evaluated, 1):.0f}% of days; top-down trend passes {100 * td_n / max(evaluated, 1):.0f}%",
            f"costs: {costs.slip * 1e4:.0f} bps slippage each side plus {costs.comm * 1e4:.1f} bps commission each side; stops are checked before targets inside a minute",
            "Not tested: a news catalyst (no news history), 4-hour bars as a trade time frame (a session holds under two), shorts (long only).",
            "Caveats: the universe is today's liquid names (survivorship); only gap-up days are candidates; best-of-N picks are inflated, so read the dev-pick-then-held lines.",
        ]
    )
    return report.render(report.trades_frame(trades), split_ord, header, split)


if __name__ == "__main__":
    try:
        text = main()
    except DataError as e:
        print(f"Stopped: {e}")
        sys.exit(1)
    print(text)
    summary = os.environ.get("GITHUB_STEP_SUMMARY")
    if summary:
        with open(summary, "a", encoding="utf-8") as fh:
            fh.write("```\n" + text + "\n```\n")
