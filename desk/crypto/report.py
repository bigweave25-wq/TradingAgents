"""Part 10: the daily report, in plain words. It only repeats what is on file; it computes no result itself."""

import json
import time

import pandas as pd

from . import news, strategies
from .store import HOUR, Store


def day(ts) -> str:
    return pd.Timestamp(int(ts), unit="ms").strftime("%b %-d %H:%M UTC")


def research_lines(store: Store) -> list[str]:
    row = store.one("SELECT run FROM experiments ORDER BY id DESC LIMIT 1")
    if not row:
        return ["No idea has been tested yet."]
    tests = store.experiments(row[0])
    mains = [t for t in tests if t["variant"] == "main"]
    passed = [t for t in mains if t["verdict"] == "PASS"]
    lines = [f"{len(passed)} of {len(mains)} ideas passed. {store.tries()} ideas and settings tried so far. Tested {row[0][:10]}."]
    for t in mains:
        name, m = strategies.BY_ID[t["idea"]].name, t["metrics"] or {}
        if not m.get("trades"):
            lines.append(f"- {t['idea']} {name}: {t['verdict'] or t['status']}")
            continue
        lines.append(
            f"- {t['idea']} {name}: {t['verdict']}. {m['avgNetPct']:+.2f}% a trade after costs over {m['trades']:,} trades, "
            f"worst fall {m['maxDrawdownPct']:.0f}%."
        )
    return lines


def paper_lines(store: Store, config: dict) -> list[str]:
    row = store.one("SELECT value FROM paper_state WHERE key = 'account'")
    if not row:
        return ["The paper account has not started."]
    a = json.loads(row[0])
    start = config["paper"]["startingCash"]
    fills = store.one("SELECT count(*) FROM paper_fills")[0]
    refused = store.one("SELECT count(*) FROM paper_refusals")[0]
    lines = [f"${a['equity']:,.2f} in pretend money (started at ${start:,.0f}), {fills} fills, {refused} orders refused by the risk limits."]
    if not fills:
        lines.append("No idea has passed, so it is holding cash.")
    return lines


def build(store: Store, config: dict, now_ms: int | None = None) -> str:
    now_ms = now_ms or int(time.time() * 1000)
    newest = store.db.execute("SELECT symbol, max(ts) FROM bars GROUP BY 1 ORDER BY 1").fetchall()
    late = [s for s, ts in newest if now_ms - ts > 3 * HOUR]
    lines = ["CRYPTO RESEARCH (paper only)", "", "IDEAS", *research_lines(store), "", "PAPER ACCOUNT", *paper_lines(store, config), "", "UNUSUAL IN THE LAST DAY"]
    odd = store.db.execute(
        "SELECT symbol, ts, kind, z, detail FROM anomalies WHERE ts > ? ORDER BY abs(z) DESC LIMIT 5", [now_ms - 24 * HOUR]
    ).fetchall()
    lines += [f"- {s} {kind}, {day(ts)}: {abs(z):.1f} times its usual swing from normal; {d}" for s, ts, kind, z, d in odd] or ["Nothing."]
    m = news.mood(store, now_ms)
    lines += ["", "NEWS (word count, context only)"]
    if m["headlines"]:
        lines.append(f"{m['headlines']} headlines, net score {m['score']:+d}.")
        lines += [f"- {title} ({source}, {score:+d})" for source, title, score in m["strongest"]]
    else:
        lines.append("No headlines read.")
    lines += ["", "DATA"]
    lines.append(f"Prices are behind for {', '.join(late)}." if late else f"Prices are current for {len(newest)} coins." if newest else "No prices on file.")
    return "\n".join(lines) + "\n"
