"""Runs every idea and its nearby settings, logs each one, and hands the results to the skeptic."""

import hashlib
from pathlib import Path

import numpy as np
import pandas as pd

from . import backtest, strategies, validate
from .settings import fee as fee_of
from .settings import slippage
from .store import Store, now_iso


def code_mark() -> str:
    """A short code for the exact program files, so a result can be tied to the code that made it."""
    here = Path(__file__).parent
    names = ("strategies.py", "backtest.py", "validate.py", "research.py", "config.json")
    return hashlib.sha256(b"".join((here / n).read_bytes() for n in names)).hexdigest()[:12]


def load_bars(store: Store, config: dict) -> dict[str, pd.DataFrame]:
    out = {}
    for symbol in config["symbols"]:
        bars = store.bars(symbol)
        if len(bars) >= 365 * 24:  # Under a year says nothing about an idea.
            out[symbol] = strategies.with_funding(bars, store.funding(symbol)) if symbol in config["fundingSymbols"] else bars
    return out


def coins_for(idea, all_bars: dict) -> dict:
    if idea.symbols != "funding":
        return all_bars
    return {s: b for s, b in all_bars.items() if "funding" in b and b["funding"].notna().sum() > 365 * 24}


def measure(idea, params, bars, fee, slips, delay=0, slip_times=1):
    """One idea with one setting on every coin: the trades and the daily returns."""
    runs = {s: backtest.run(b, idea.rule(b, params), fee, slips[s] * slip_times, delay) for s, b in bars.items()}
    trades = {s: r.trades for s, r in runs.items()}
    pooled = pd.concat([t.assign(symbol=s) for s, t in trades.items()], ignore_index=True)
    return trades, pooled, backtest.portfolio({s: backtest.by_day(r.hourly) for s, r in runs.items()})


def as_tuples(trades: pd.DataFrame) -> list[tuple]:
    return [(int(a), int(b), float(n)) for a, b, n in zip(trades["entry_ts"], trades["exit_ts"], trades["net"], strict=True)]


def peek_test(idea, params, bars, cuts: int = 12, seed: int = 5) -> int:
    """Cuts the history short at random hours. If the last answers differ from the full replay's, the rule saw
    the future."""
    rng, wrong = np.random.default_rng(seed), 0
    names = sorted(bars)
    for k in range(cuts):
        b = bars[names[k % len(names)]]
        end = int(rng.integers(len(b) // 2, len(b)))
        full, short = idea.rule(b, params), idea.rule(b.iloc[:end], params)
        wrong += not np.array_equal(full.to_numpy()[:end], short.to_numpy())
    return wrong


def mean(x: pd.Series) -> float:
    return float(x.mean()) if len(x) else 0.0


def run_all(store: Store, config: dict, log=print) -> dict:
    run = now_iso()
    data, code = store.fingerprint(), code_mark()
    all_bars = load_bars(store, config)
    if not all_bars:
        raise SystemExit("No coin has a year of prices on file. Run `update` first.")
    fee, slips = fee_of(config), {s: slippage(config, s) for s in all_bars}
    split = int(pd.Timestamp(config["holdoutFrom"], tz="UTC").timestamp() * 1000)
    raw = {s: validate.Bars(store, s) for s in all_bars}

    # Every test is written down first, so the count of tries includes the ones that fail.
    planned = []
    for idea in strategies.IDEAS:
        for k, params in enumerate([idea.params, *idea.variants]):
            planned.append((idea, params, "main" if k == 0 else f"variant {k}", store.plan(run, idea.id, "main" if k == 0 else f"variant {k}", params, data, code)))
    tries = store.tries()

    done = []
    for idea, params, variant, exp in planned:
        bars = coins_for(idea, all_bars)
        if not bars:
            store.finish(exp, "skipped", {}, "NO DATA", ["no funding history could be reached"])
            done.append({"idea": idea, "params": params, "variant": variant, "exp": exp, "stats": None})
            continue
        trades, pooled, days = measure(idea, params, bars, fee, slips)
        s = {**backtest.trade_stats(pooled), **backtest.stats(days)}
        done.append({"idea": idea, "params": params, "variant": variant, "exp": exp, "stats": s, "trades": trades, "pooled": pooled, "days": days, "bars": bars})
        log(f"{idea.id} {variant} ({strategies.label(params)}): {s}")

    def differences(d) -> list[str]:
        """Every trade of this test that the skeptic's own program did not make in the same way."""
        rates = {s: list(store.funding(s).itertuples(index=False, name=None)) if d["idea"].symbols == "funding" else [] for s in d["bars"]}
        return [
            f"{s}: {x}"
            for s in d["bars"]
            for x in validate.compare(as_tuples(d["trades"][s]), validate.replay(raw[s], d["idea"].id, d["params"], rates[s], fee, slips[s]))
        ]

    def since_split(days: pd.Series) -> dict:
        return backtest.stats(days[days.index >= split // backtest.DAY])

    results = []
    for d in done:
        if d["stats"] is None:
            if d["variant"] == "main":
                results.append({"id": d["idea"].id, "verdict": "NO DATA"})
            continue
        if d["variant"] != "main" or not d["stats"]["trades"]:
            verdict = "NO TRADES" if not d["stats"]["trades"] else "VARIANT"
            differ = differences(d)
            store.finish(d["exp"], "done", {**d["stats"], "mismatches": len(differ), "differences": differ[:20]}, verdict)
            continue
        idea, params, bars, pooled = d["idea"], d["params"], d["bars"], d["pooled"]
        ours = {s: as_tuples(t) for s, t in d["trades"].items()}
        differ = differences(d)
        everything = [t for ts in ours.values() for t in ts]
        _, late, _ = measure(idea, params, bars, fee, slips, delay=1)
        _, slippery, _ = measure(idea, params, bars, fee, slips, slip_times=2)
        hold_days = backtest.portfolio({
            s: backtest.by_day(backtest.run(b, pd.Series(True, index=b.index), fee, slips[s]).hourly) for s, b in bars.items()
        })
        hold = backtest.stats(hold_days)
        near = [x["stats"]["avgNetPct"] > 0 for x in done if x["idea"].id == idea.id and x["variant"] != "main" and x["stats"] and x["stats"]["trades"]]
        gains = {s: sum(t[2] for t in ts) for s, ts in ours.items()}
        won = sum(g for g in gains.values() if g > 0)
        placebo, random_avg = validate.beats_random(ours, raw, fee, slips)
        facts = {
            "mismatches": len(differ),
            "trades": len(everything),
            "cuts": 12,
            "peeks": peek_test(idea, params, bars),
            "months": len({validate.month(t[0]) for t in everything}),
            "avg": mean(pooled["net"]),
            "floor": validate.floor_of_average(everything),
            "dev": mean(pooled.loc[pooled["entry_ts"] < split, "net"]),
            "holdout": mean(pooled.loc[pooled["entry_ts"] >= split, "net"]),
            "variantsPositive": 100 * sum(near) / len(near) if near else 0.0,
            "late": mean(late["net"]),
            "slippery": mean(slippery["net"]),
            "placebo": placebo,
            "randomAvg": random_avg,
            "sharpe": d["stats"]["sharpe"],
            "holdSharpe": hold["sharpe"],
            "luck": validate.luck(d["days"].to_numpy(), tries),
            "tries": tries,
            "oneCoin": 100 * max(gains.values()) / won if won > 0 else 100.0,
            "anyCoinWon": won > 0,
        }
        verdict, checks = validate.judge(facts)
        cheaper = {
            name: round(100 * mean(measure(idea, params, bars, pct / 100, slips)[1]["net"]), 4)
            for name, pct in config["costScenarios"].items()
        }
        metrics = {
            **d["stats"], "facts": facts, "checks": checks, "hold": hold, "avgNetPctAtOtherFees": cheaper,
            "sinceSplit": since_split(d["days"]), "holdSinceSplit": since_split(hold_days),
            "withoutBest10Pct": round(100 * mean(pooled["net"].sort_values().iloc[:-10]), 4),
            "differences": differ[:20], "coins": {s: {"trades": len(ts), "avgNetPct": round(100 * float(np.mean([t[2] for t in ts])), 4) if ts else None} for s, ts in ours.items()},
            "tradesDev": int((pooled["entry_ts"] < split).sum()), "tradesHoldout": int((pooled["entry_ts"] >= split).sum()),
        }
        store.finish(d["exp"], "done", metrics, verdict, [c["check"] for c in checks if not c["ok"]])
        results.append({"id": idea.id, "verdict": verdict, "metrics": metrics})
        log(f"{idea.id}: {verdict}; failed: {[c['check'] for c in checks if not c['ok']]}")
    return {"run": run, "data": data, "code": code, "tries": tries, "results": results}


def snippet(store: Store, symbol: str = "BTC/USD", hours: int = 1000) -> dict:
    """The attached buy-the-drop code exactly as sent (no costs, overlapping signals all counted), on the newest
    1,000 hours and on the whole history, beside the same trades with costs."""
    bars = store.bars(symbol)
    real = bars[bars["real"]]
    out = {}
    for name, df in (("last 1,000 hours", real.iloc[-(hours - 1):]), ("whole history", real)):
        df = df[["open", "close"]].copy()
        df["return"] = df["close"].pct_change()
        signal = df["return"] < -0.02
        future = df["open"].shift(-5) / df["open"].shift(-1) - 1
        r = future[signal].dropna()
        out[name] = {
            "from": str(pd.Timestamp(int(df.index[0]), unit="ms").date()),
            "to": str(pd.Timestamp(int(df.index[-1]), unit="ms").date()),
            "events": len(r),
            "averagePct": round(100 * mean(r), 4),
            "winRatePct": round(100 * float((r > 0).mean()), 1) if len(r) else None,
            "overlapping": int((np.diff(np.flatnonzero(signal.to_numpy())) < 5).sum()),
        }
    return out
