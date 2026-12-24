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
    row = store.one("SELECT value FROM state WHERE key = 'account'")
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


def results(store: Store, research: dict, snippet: dict, quality: dict, check: dict) -> str:
    """The full results page: every idea, every answer the skeptic gave, every setting tried."""
    tests = store.experiments(research["run"])
    mains = {t["idea"]: t for t in tests if t["variant"] == "main"}
    out = [
        f"Run {research['run']}. Data code `{research['data']}`, program code `{research['code']}`: the same two codes give the "
        f"same numbers. {research['tries']} ideas and settings tried. The skeptic's own program repeated all of them: "
        f"{sum((t['metrics'] or {}).get('mismatches', (t['metrics'] or {}).get('facts', {}).get('mismatches', 0)) for t in tests)} trades differed.", "",
        "## The attached buy-the-drop code, exactly as sent", "",
        "No costs, and overlapping signals each counted.", "",
        "| Prices | Dates | Signals | Average | Won |", "| --- | --- | --- | --- | --- |",
    ]
    out += [f"| {n} | {s['from']} to {s['to']} | {s['events']:,} | {s['averagePct']:+.3f}% | {s['winRatePct'] or 0:.0f}% |" for n, s in snippet.items()]
    out += ["", "## Every idea, after costs", "", "| Idea | Verdict | Trades | Won | Average trade | Before costs | Total | Worst fall | Just holding |", "| --- | --- | --- | --- | --- | --- | --- | --- | --- |"]
    for i, t in mains.items():
        m = t["metrics"] or {}
        if not m.get("trades"):
            out.append(f"| {i} {strategies.BY_ID[i].name} | {t['verdict']} | | | | | | | |")
            continue
        out.append(
            f"| {i} {strategies.BY_ID[i].name} | {t['verdict']} | {m['trades']:,} | {m['winRatePct']:.0f}% | {m['avgNetPct']:+.2f}% | {m['avgGrossPct']:+.2f}% "
            f"| {m['totalPct']:+,.0f}% | {m['maxDrawdownPct']:.0f}% | {m['hold']['totalPct']:+,.0f}%, fell {m['hold']['maxDrawdownPct']:.0f}% |"
        )
    for i, t in mains.items():
        idea, m = strategies.BY_ID[i], t["metrics"] or {}
        out += ["", f"## {i}: {idea.name}", "", f"**Why it might work:** {idea.why}", "", f"**Buy:** {idea.entry}", "", f"**Sell:** {idea.exit}", ""]
        if not m.get("trades"):
            continue
        out += [f"**Verdict: {t['verdict']}**", "", "| The skeptic asked | Answer | Detail |", "| --- | --- | --- |"]
        out += [f"| {c['check']} | {'yes' if c['ok'] else 'NO'} | {c['detail']} |" for c in m["checks"]]
        a, h = m["sinceSplit"], m["holdSinceSplit"]
        out += ["", f"**On the held-out dates alone:** {a['totalPct']:+.0f}% with a worst fall of {a['maxDrawdownPct']:.0f}%, against {h['totalPct']:+.0f}% for just holding.", ""]
        out += [f"**Without its 10 best trades:** {m['withoutBest10Pct']:+.2f}% a trade.", ""]
        out += ["Average trade at cheaper fees: " + "; ".join(f"{k} {v:+.2f}%" for k, v in m["avgNetPctAtOtherFees"].items()) + ".", ""]
        out += ["By coin: " + "; ".join(f"{s} {c['avgNetPct']:+.2f}% over {c['trades']}" for s, c in m["coins"].items() if c["trades"]) + ".", ""]
        out += ["| Setting tried | Trades | Average trade | Total | Worst fall |", "| --- | --- | --- | --- | --- |"]
        for v in (x for x in tests if x["idea"] == i):
            s = v["metrics"]
            if s.get("trades"):
                out.append(f"| {strategies.label(v['params'])}{' (the written idea)' if v['variant'] == 'main' else ''} | {s['trades']:,} | {s['avgNetPct']:+.2f}% | {s['totalPct']:+,.0f}% | {s['maxDrawdownPct']:.0f}% |")
    out += ["", "## The prices behind it", "", "| Coin | From | To | Hours | Hours with no trades | Longest gap | Typical difference from Bitstamp |", "| --- | --- | --- | --- | --- | --- | --- |"]
    for s, q in quality.items():
        c = check.get(s, {})
        typical = f"{c['medianDiffPct']:.3f}% over {c['hours']:,} hours" if "hours" in c else f"not checked ({c.get('error', 'no overlap')})"
        out.append(f"| {s} | {q['from']} | {q['to']} | {q['hours']:,} | {q['missingHours']:,} | {q['longestGapHours']} hours | {typical} |")
    return "\n".join(out) + "\n"
