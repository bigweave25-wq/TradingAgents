"""The go-live scorecard, from the bridge's own ledger: did the plumbing work, and what did the trades earn.

Two different questions, kept apart:
- Plumbing: every sent ticket ended done or expired (none stuck), and every day ended flat.
- Results: trades, win rate, average R (P&L divided by the ticket's planned risk), total P&L, and entry
  slippage: how far each fill landed from the price that triggered it, in cents and in R.
"""

from __future__ import annotations

import json


def report_text(rows) -> str:
    rows = [r for r in rows if r["status"] != "skipped"]
    if not rows:
        return "Nothing sent yet."
    sessions = sorted({r["session"] for r in rows})
    stuck = [r for r in rows if r["status"] in ("sent", "working", "flat")]
    trades = [r for r in rows if r["status"] == "done" and r["entry_avg"] is not None and r["pnl"] is not None]
    rs, slips, slip_r = [], [], []
    for r in trades:
        t = json.loads(r["body"])
        long = t["action"] == "buy"
        near = t["entry"]["low"] if long else t["entry"]["high"]
        risk = t.get("riskDollars") or 0
        if risk > 0:
            rs.append(r["pnl"] / risk)
        slip = (r["entry_avg"] - near) if long else (near - r["entry_avg"])
        slips.append(slip)
        per_share_risk = abs((t["entry"]["high"] if long else t["entry"]["low"]) - t["stop"])
        if per_share_risk > 0:
            slip_r.append(slip / per_share_risk)
    avg = lambda xs: sum(xs) / len(xs) if xs else None  # noqa: E731
    wins = sum(1 for r in trades if r["pnl"] > 0)
    lines = [
        f"Sessions: {len(sessions)} ({sessions[0]} to {sessions[-1]}). Tickets sent: {len(rows)}.",
        f"Filled trades: {len(trades)}. Expired or never filled: {sum(1 for r in rows if r['status'] == 'expired')}.",
        "",
        "PLUMBING",
        f"  Tickets not finished cleanly: {len(stuck)}"
        + ("" if not stuck else " -> " + ", ".join(f"{r['session']} {r['symbol']} ({r['status']})" for r in stuck)),
        "",
        "RESULTS",
        f"  Win rate: {wins}/{len(trades)}" if trades else "  Win rate: no filled trades yet",
        f"  Average R: {avg(rs):+.2f}" if rs else "  Average R: n/a",
        f"  Total P&L: ${sum(r['pnl'] for r in trades):,.2f}",
        f"  Entry slippage: {avg(slips) * 100:+.1f} cents a share, {avg(slip_r):+.3f}R a trade (positive = worse than the trigger)"
        if slips
        else "  Entry slippage: n/a",
        "",
    ]
    if len(trades) < 20:
        lines.append(
            f"{len(trades)} trades is enough to judge the plumbing, not the strategy: a result over fewer than"
            " 50 trades can be luck either way (the desk's money gate asks for 50)."
        )
    return "\n".join(lines)
