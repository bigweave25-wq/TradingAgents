"""Part 8: follows ideas forward with pretend money.

Only an idea the skeptic passed is traded, plus any the owner lists under paper.unproven in config.json, which
are marked UNPROVEN everywhere. Fills work as in the backtest: decided at the end of one hour, filled at the
next hour's open, with the same fee and slippage. Every buy goes through risk.py first.
"""

import json

import pandas as pd

from . import research, risk, strategies
from .settings import fee as fee_of
from .settings import slippage
from .store import HOUR, Store

DAY = 24 * HOUR


def eligible(store: Store, config: dict) -> dict[str, str]:
    row = store.one("SELECT run FROM experiments WHERE variant = 'main' ORDER BY id DESC LIMIT 1")
    passed = store.db.execute(
        "SELECT idea FROM experiments WHERE run = ? AND variant = 'main' AND verdict = 'PASS'", [row[0]]
    ).fetchall() if row else []
    out = {i: "UNPROVEN" for i in config["paper"].get("unproven", []) if i in strategies.BY_ID}
    return out | {i: "PASSED" for (i,) in passed}


def _load(store: Store, config: dict, first: int) -> dict:
    row = store.one("SELECT value FROM paper_state WHERE key = 'account'")
    if row:
        return json.loads(row[0])
    cash = float(config["paper"]["startingCash"])
    return {"cash": cash, "held": {}, "last": first, "dayOpen": cash, "equity": cash}


def step(store: Store, config: dict, ideas: dict[str, str] | None = None) -> dict:
    """Moves the account through every hour finished since the last run. Running it twice changes nothing."""
    ideas = eligible(store, config) if ideas is None else ideas
    bars = research.load_bars(store, config)
    if not bars:
        return {"error": "no prices on file"}
    end = max(int(b.index[-1]) for b in bars.values())
    acct = _load(store, config, end)
    # Something still held is followed until its rule sells it, even if the idea has since lost its pass.
    follow = set(ideas) | {k.split("|")[0] for k in acct["held"]}
    want = {
        f"{i}|{s}": strategies.BY_ID[i].rule(b, strategies.BY_ID[i].params)
        for i in sorted(follow) for s, b in research.coins_for(strategies.BY_ID[i], bars).items()
    }
    fee = fee_of(config)

    def price(symbol: str, ts: int, col: str) -> float:
        b = bars[symbol]
        return float(b.at[ts, col]) if ts in b.index else float(b["close"].iloc[-1])

    def worth(ts: int, col: str) -> float:
        return sum(units * price(k.split("|")[1], ts, col) for k, units in acct["held"].items())

    curve, fills, refusals = [], [], []
    for ts in range(acct["last"] + HOUR, end + HOUR, HOUR):
        if ts % DAY == 0:
            acct["dayOpen"] = acct["equity"]
        moves = []
        for key, w in want.items():
            symbol = key.split("|")[1]
            if ts not in w.index or ts - HOUR not in w.index or not bars[symbol].at[ts, "real"]:
                continue
            now, before = bool(w[ts - HOUR]), bool(w.get(ts - 2 * HOUR, False))
            if key in acct["held"] and not now:
                moves.append((0, key, symbol))
            elif key not in acct["held"] and now and not before and key.split("|")[0] in ideas:
                moves.append((1, key, symbol))
        for is_buy, key, symbol in sorted(moves):  # Sales first: they free up room.
            slip, idea, opened = slippage(config, symbol), key.split("|")[0], price(symbol, ts, "open")
            exposure = worth(ts, "open")
            if is_buy:
                order = float(config["paper"]["orderDollars"])
                reason = risk.why_not(order, exposure, acct["cash"] + exposure - acct["dayOpen"])
                if reason is None and order * (1 + fee) > acct["cash"] + 1e-9:
                    reason = "not enough pretend cash"
                if reason:
                    refusals.append([idea, symbol, ts, reason])
                    continue
                at = opened * (1 + slip)
                units, charge = order / at, order * fee
                acct["cash"] -= order + charge
                acct["held"][key] = units
            else:
                at, units = opened * (1 - slip), acct["held"][key]
                value = units * at
                if not risk.risk_check(value, exposure, 0.0, reducing=True, held=units * opened):
                    continue
                charge = value * fee
                acct["cash"] += value - charge
                del acct["held"][key]
            fills.append([idea, symbol, ts, "buy" if is_buy else "sell", units, at, charge])
        held = worth(ts, "close")
        acct["equity"], acct["last"] = acct["cash"] + held, ts
        curve.append([ts, acct["equity"], held])
    # All or nothing, so a crash can't leave the cash and the fills telling different stories.
    store.db.execute("BEGIN")
    if curve:
        store._upsert("paper_equity", pd.DataFrame(curve, columns=["ts", "equity", "exposure"]))
    for table, rows in (("paper_fills", fills), ("paper_refusals", refusals)):
        if rows:
            store.db.executemany(f"INSERT INTO {table} VALUES ({', '.join('?' * len(rows[0]))})", rows)
    store.db.execute("INSERT OR REPLACE INTO paper_state VALUES ('account', ?)", [json.dumps(acct)])
    store.db.execute("COMMIT")
    return {"ideas": ideas, **acct, "asOf": str(pd.Timestamp(acct["last"], unit="ms"))}
