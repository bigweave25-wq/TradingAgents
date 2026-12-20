"""Runs one research task and prints aggregates only. Research only: reads market data and SEC filings.

RESEARCH_TASK is thirteenf, fundamentals, survivorship or gamma (the last reads Unusual Whales with
UNUSUAL_WHALES_API_KEY). Settings come from RESEARCH_* environment variables;
the Alpaca keys from ALPACA_API_KEY_ID / ALPACA_API_SECRET_KEY, the optional SEC contact from SEC_CONTACT_EMAIL.
Nothing is written to disk: bars and filings live in memory for the run, and the log shows counts, averages and
ranges only (no price, no date of a trade, no position).
"""

from __future__ import annotations

import os
import random
import re
import sys

from . import common as cm
from .edgar import Client as EdgarClient
from intraday.alpaca import Client as AlpacaClient


def main() -> str:
    task = os.environ.get("RESEARCH_TASK", "")
    if task not in ("thirteenf", "fundamentals", "survivorship", "gamma"):
        raise SystemExit("RESEARCH_TASK must be thirteenf, fundamentals, survivorship or gamma")
    if task == "gamma" and not os.environ.get("UNUSUAL_WHALES_API_KEY", "").strip():
        # Stop before any slow part: this task reads its history from Unusual Whales' API plan.
        raise SystemExit("::error::UNUSUAL_WHALES_API_KEY must be set as a repository secret for the gamma task.")
    if task in ("thirteenf", "fundamentals") and not re.fullmatch(r"[^\s@]+@[^\s@]+\.[^\s@]+", os.environ.get("SEC_CONTACT_EMAIL", "").strip()):
        # The SEC turns away automated readers that do not name a contact (HTTP 403), as the desk's own SEC
        # reader (src/data/sec.ts) also requires. Stop before the slow part rather than after it.
        raise SystemExit("::error::SEC_CONTACT_EMAIL (a repository secret or variable holding a contact email) must be set for this task: the SEC refuses readers that do not name one.")
    start = cm.env_date("RESEARCH_START", "2015-12-01")
    end = cm.env_date("RESEARCH_END", cm.yesterday())
    split = cm.env_date("RESEARCH_SPLIT", "2022-01-01")
    max_symbols = int(cm.env_num("RESEARCH_MAX_SYMBOLS", 100000, 20, 100000))
    feed = os.environ.get("RESEARCH_FEED", "") or "sip"
    if task == "gamma":
        from . import gamma as gm

        timeframe = os.environ.get("RESEARCH_GAMMA_TIMEFRAME", "") or "1Y"
        if timeframe not in ("1Y", "2Y"):
            raise SystemExit("RESEARCH_GAMMA_TIMEFRAME must be 1Y or 2Y")
        names = int(cm.env_num("RESEARCH_GAMMA_NAMES", 50, 10, len(gm.STOCKS)))
        print(f"task gamma; {timeframe} of feed history; {names} stocks for options flow; bars to {end}", flush=True)
        return _report(task, gm.run(end, feed, timeframe, names))
    syms = cm.universe(max_symbols)
    if "SPY" not in syms:
        syms = ["SPY"] + syms
    print(f"task {task}; {len(syms)} stocks; bars {start} to {end}; dev before {split}, held-out from {split}", flush=True)
    alp = AlpacaClient.from_env(feed, pace=0.35)
    raw = cm.fetch_daily(alp, syms, start, end)
    w = cm.to_wide(raw)
    print(f"daily bars read for {w.C.shape[1]} stocks over {len(w.idx)} days (feed {alp.feed})", flush=True)
    lines: list[str] = []
    if task == "thirteenf":
        from . import thirteenf as tf

        cli = EdgarClient.from_env()
        top_n = int(cm.env_num("RESEARCH_TOP_FUNDS", 40, 5, 60))
        quarters = cm.recent_quarters(end, 4)
        funds = tf.resolve_funds(cli, quarters, tf.FUNDS)
        print(f"funds matched on EDGAR: {len(funds)} of {len(tf.FUNDS)}", flush=True)
        filings = tf.load_filings(cli, dict(list(funds.items())[:top_n]), start)
        held_by: dict[str, set[str]] = {}
        for f in filings:
            for c in f["hold"]:
                held_by.setdefault(c, set()).add(f["fund"])
        want = sorted((c for c, v in held_by.items() if len(v) >= 3), key=lambda c: -len(held_by[c]))
        cap = int(cm.env_num("RESEARCH_MAX_CUSIPS", 3000, 100, 20000))
        print(f"{len(filings)} filings; {len(held_by)} CUSIPs held, {len(want)} held by 3+ funds (mapping up to {cap})", flush=True)
        cs = tf.map_cusips(want[:cap])
        names = [s for s in w.C.columns if s not in cm.SECTOR_ETFS]
        w2 = w.subset(names + (["SPY"] if "SPY" in w.C else []))
        cs = {c: s for c, s in cs.items() if s in w2.C.columns}
        print(f"CUSIPs matched to the stock list: {len(cs)}", flush=True)
        count, wsum, adds = tf.build_signals(filings, cs, w2.idx, list(w2.C.columns))
        lines = tf.analyze(w2, count, wsum, adds, split)
    elif task == "fundamentals":
        from . import fundamentals as fd

        cli = EdgarClient.from_env()
        names = [s for s in w.C.columns if s not in cm.SECTOR_ETFS]
        tables = fd.load_tables(cli, names)
        w2 = w.subset(names + (["SPY"] if "SPY" in w.C else []))
        lines = fd.analyze(w2, tables, split)
    else:
        from . import survivorship as sv

        key, secret = os.environ["ALPACA_API_KEY_ID"], os.environ["ALPACA_API_SECRET_KEY"]
        dead, host = sv.inactive_symbols(key, secret)
        dead = [s for s in dead if s not in set(syms)]
        cap = int(cm.env_num("RESEARCH_MAX_DEAD", 2500, 50, 20000))
        random.Random(11).shuffle(dead)
        print(f"inactive US stocks listed: {len(dead)} (host answered); reading bars for up to {cap}", flush=True)
        raw_dead = cm.fetch_daily(alp, dead[:cap], start, end)
        keep = {s: r for s, r in raw_dead.items() if len(r) >= 300}
        print(f"inactive stocks with 300+ daily bars: {len(keep)} of {min(cap, len(dead))} asked", flush=True)
        ended_early = sum(1 for r in keep.values() if r[-1]["t"][:10] < end[:7] + "-01")
        print(f"  of those, bars ended before the last month: {ended_early}", flush=True)
        both = cm.to_wide({**raw, **keep}, min_rows=300)
        alive = both.subset([s for s in both.C.columns if s in raw])
        lines = sv.compare(alive.subset([s for s in alive.C.columns if s not in cm.SECTOR_ETFS or s == "SPY"]),
                           both.subset([s for s in both.C.columns if s not in cm.SECTOR_ETFS or s == "SPY"]), split)
    return _report(task, lines)


def _report(task: str, lines: list[str]) -> str:
    text = "\n".join(lines)
    print(text)
    summ = os.environ.get("GITHUB_STEP_SUMMARY")
    if summ:
        with open(summ, "a") as fh:
            fh.write(f"## Research: {task}\n\n```\n{text}\n```\n")
    return text


if __name__ == "__main__":
    sys.exit(0 if main() is not None else 1)
