"""Part 6: the skeptic. Its job is to find a reason to say no.

This file shares no code with strategies.py or backtest.py. It reads the raw rows itself, works out every signal
with plain loops, and trades them with its own cash account. If the two programs disagree on any trade, the
result is thrown out. Then it asks ten questions, and one "no" is enough to fail an idea.
"""

import math
from bisect import bisect_left, insort
from statistics import NormalDist

import numpy as np

HOUR = 3_600_000
DAY = 86_400_000
RULES = {
    "minTrades": 100,
    "minMonths": 24,
    "variantsPositivePct": 75,
    "luckPct": 95,
    "placeboPct": 95,
    "maxOneCoinSharePct": 60,
}


class Bars:
    """One coin's hours, read straight from DuckDB."""

    def __init__(self, store, symbol: str):
        exchange = store.one(
            "SELECT exchange FROM bars WHERE symbol = ? GROUP BY exchange ORDER BY count(*) DESC, exchange LIMIT 1",
            [symbol],
        )[0]
        rows = store.db.execute(
            "SELECT ts, open, high, low, close, volume FROM bars WHERE symbol = ? AND exchange = ? ORDER BY ts",
            [symbol, exchange],
        ).fetchall()
        self.ts, self.o, self.h, self.l, self.c, self.v, self.real = [], [], [], [], [], [], []
        for ts, o, h, l, c, v in rows:
            while self.ts and self.ts[-1] + HOUR < ts:
                last = self.c[-1]
                self._add(self.ts[-1] + HOUR, last, last, last, last, 0.0, False)
            self._add(ts, o, h, l, c, v, True)

    def _add(self, ts, o, h, l, c, v, real):
        for name, value in zip(("ts", "o", "h", "l", "c", "v", "real"), (ts, o, h, l, c, v, real), strict=True):
            getattr(self, name).append(value)


def _drop(b: Bars, p: dict, rates) -> list[bool]:
    return [i > 0 and b.c[i] / b.c[i - 1] - 1 < -p["dropPct"] / 100 for i in range(len(b.c))]


def _panic(b: Bars, p: dict, rates) -> list[bool]:
    out = []
    for i in range(len(b.c)):
        if i < 168:
            out.append(False)
            continue
        normal = math.fsum(b.v[i - 168 : i]) / 168
        out.append(normal > 0 and b.c[i] / b.c[i - 1] - 1 <= -p["dropPct"] / 100 and b.v[i] >= p["volume"] * normal)
    return out


def _clock(b: Bars, p: dict, rates) -> list[bool]:
    return [(t // HOUR + 1) % 24 == p["hour"] % 24 for t in b.ts]


def _funding(b: Bars, p: dict, rates) -> list[bool]:
    known: dict[int, list[float]] = {}
    for ts, rate in rates:
        known.setdefault(ts - ts % HOUR + HOUR, []).append(rate)
    got = [math.fsum(known[t]) / len(known[t]) if t in known else None for t in b.ts]
    avg: list[float | None] = []
    for i in range(len(got)):
        recent = [x for x in got[max(0, i - 71) : i + 1] if x is not None]
        alive = any(x is not None for x in got[max(0, i - 23) : i + 1])
        avg.append(math.fsum(recent) / len(recent) if recent and alive else None)
    out, size, line, holes = [], 90 * 24, [], 0
    for i, x in enumerate(avg):
        # `line` holds the 90 days before this hour in order of size; `holes` counts hours with no rate in them.
        if x is None or i < size or holes:
            out.append(False)
        else:
            where = p["pct"] / 100 * (size - 1)
            low = int(where)
            out.append(x < line[low] + (line[low + 1] - line[low]) * (where - low))
        if x is None:
            holes += 1
        else:
            insort(line, x)
        if i >= size:
            gone = avg[i - size]
            if gone is None:
                holes -= 1
            else:
                line.pop(bisect_left(line, gone))
    return out


def _days(b: Bars):
    """(index of the day's last hour, high, low, close) for each whole UTC day."""
    out, i = [], 0
    while i < len(b.ts):
        if b.ts[i] % DAY == 0 and i + 23 < len(b.ts):
            out.append((i + 23, max(b.h[i : i + 24]), min(b.l[i : i + 24]), b.c[i + 23]))
            i += 24
        else:
            i += 1
    return out


def _by_day(b: Bars, answer) -> list[bool]:
    days, out, state, at = _days(b), [], False, 0
    for i in range(len(b.ts)):
        if at < len(days) and days[at][0] == i:
            state = answer(days, at, state)
            at += 1
        out.append(state)
    return out


def _trend(b: Bars, p: dict, rates) -> list[bool]:
    n = p["days"]

    def answer(days, k, state):
        return k + 1 >= n and days[k][3] > math.fsum(d[3] for d in days[k + 1 - n : k + 1]) / n

    return _by_day(b, answer)


def _breakout(b: Bars, p: dict, rates) -> list[bool]:
    def answer(days, k, state):
        if k >= p["enter"] and days[k][3] > max(d[1] for d in days[k - p["enter"] : k]):
            return True
        if k >= p["exit"] and days[k][3] < min(d[2] for d in days[k - p["exit"] : k]):
            return False
        return state

    return _by_day(b, answer)


EVENTS = {"S0": _drop, "H3": _panic, "H4": _funding, "H5": _clock}
STATES = {"H1": _trend, "H2": _breakout}


def replay(b: Bars, idea: str, p: dict, rates, fee: float, slip: float) -> list[tuple[int, int, float]]:
    """Trades as (bought at, sold at, net return), from a cash account that starts each trade with $1."""
    if idea in EVENTS:
        fires, want, i = EVENTS[idea](b, p, rates), [False] * len(b.ts), 0
        while i < len(fires):
            if fires[i]:
                for j in range(i, min(i + p["hold"], len(want))):
                    want[j] = True
                i += p["hold"] + 1
            else:
                i += 1
    else:
        want = STATES[idea](b, p, rates)
    trades, coins, bought = [], 0.0, 0
    for i in range(1, len(b.ts)):
        if not b.real[i]:
            continue
        if want[i - 1] and coins == 0:
            coins, bought = 1 / (b.o[i] * (1 + slip) * (1 + fee)), b.ts[i]
        elif not want[i - 1] and coins > 0:
            trades.append((bought, b.ts[i], coins * b.o[i] * (1 - slip) * (1 - fee) - 1))
            coins = 0.0
    if coins > 0:
        trades.append((bought, b.ts[-1], coins * b.c[-1] * (1 - slip) * (1 - fee) - 1))
    return trades


def compare(ours: list[tuple], theirs: list[tuple]) -> list[str]:
    """Every difference between the backtest's trades and this file's own."""
    if len(ours) != len(theirs):
        return [f"{len(ours)} trades against {len(theirs)}"]
    return [
        f"trade bought at {a[0]}: {a} against {b}"
        for a, b in zip(ours, theirs, strict=True)
        if a[0] != b[0] or a[1] != b[1] or abs(a[2] - b[2]) > 1e-9
    ]


def month(ts: int) -> int:
    d = np.datetime64(int(ts), "ms").astype("datetime64[M]")
    return int(d.astype(int))


def floor_of_average(trades: list[tuple], draws: int = 2000, seed: int = 7) -> float:
    """The low end of a 95% range for the average trade, resampling whole months so clustered trades do not
    pass for independent ones."""
    groups: dict[int, list[float]] = {}
    for t in trades:
        groups.setdefault(month(t[0]), []).append(t[2])
    sums = np.array([sum(g) for g in groups.values()])
    counts = np.array([len(g) for g in groups.values()])
    pick = np.random.default_rng(seed).integers(0, len(sums), (draws, len(sums)))
    return float(np.quantile(sums[pick].sum(1) / counts[pick].sum(1), 0.025))


def beats_random(by_coin: dict[str, list[tuple]], bars: dict[str, Bars], fee: float, slips: dict, draws=500, seed=11):
    """Share of random schedules (same coins, same number of trades, same holding times) that did worse."""
    rng, totals, n = np.random.default_rng(seed), np.zeros(draws), 0
    for symbol, trades in by_coin.items():
        if not trades:
            continue
        o = np.array(bars[symbol].o)
        hours = np.array([max(1, (t[1] - t[0]) // HOUR) for t in trades])
        room = np.maximum(1, len(o) - hours)
        starts = (rng.random((draws, len(hours))) * room).astype(int)
        s = slips[symbol]
        totals += (o[starts + hours - (starts + hours >= len(o))] / o[starts] * (1 - s) * (1 - fee) / ((1 + s) * (1 + fee)) - 1).sum(1)
        n += len(hours)
    actual = sum(t[2] for ts in by_coin.values() for t in ts) / n
    return float((totals / n < actual).mean() * 100), float(totals.mean() / n)


def luck(days: np.ndarray, tries: int) -> float:
    """The chance (%) that the result is better than the best of `tries` worthless ideas would look by luck: the
    deflated Sharpe ratio (Bailey and Lopez de Prado, 2014), with the spread that worthless ideas have by chance
    alone over this many days. The spread seen among the desk's own tries can't be used: ideas that lose steadily
    to fees stretch it so far that nothing could ever pass."""
    n, sd = len(days), days.std(ddof=1)
    if n < 30 or sd == 0:
        return 0.0
    z, sr = (days - days.mean()) / sd, days.mean() / sd
    nd, g = NormalDist(), 0.5772156649
    tries = max(tries, 2)
    bar = ((1 - g) * nd.inv_cdf(1 - 1 / tries) + g * nd.inv_cdf(1 - 1 / (tries * math.e))) / n**0.5
    wobble = math.sqrt(max(1e-12, 1 - (z**3).mean() * sr + ((z**4).mean() - 1) / 4 * sr**2))
    return nd.cdf((sr - bar) * math.sqrt(n - 1) / wobble) * 100


def judge(f: dict) -> tuple[str, list[dict]]:
    """The ten questions. `f` holds the facts; the answer is PASS only if all ten hold."""
    r = RULES
    checks = [
        ("Same trades from a second program", f["mismatches"] == 0, f"{f['mismatches']} of {f['trades']} differ"),
        ("No peeking ahead", f["peeks"] == 0, f"{f['peeks']} of {f['cuts']} cut-short replays changed the past"),
        (
            "Enough trades",
            f["trades"] >= r["minTrades"] and f["months"] >= r["minMonths"],
            f"{f['trades']} trades in {f['months']} months (needs {r['minTrades']} in {r['minMonths']})",
        ),
        ("Makes money after costs", f["avg"] > 0 and f["floor"] > 0, f"average {f['avg']:+.2%}, low end {f['floor']:+.2%}"),
        ("Works on held-out years too", f["dev"] > 0 and f["holdout"] > 0, f"before {f['dev']:+.2%}, held out {f['holdout']:+.2%}"),
        (
            "Not one lucky setting",
            f["variantsPositive"] >= r["variantsPositivePct"],
            f"{f['variantsPositive']:.0f}% of nearby settings make money (needs {r['variantsPositivePct']}%)",
        ),
        ("Survives slower fills and double slippage", f["late"] > 0 and f["slippery"] > 0, f"an hour late {f['late']:+.2%}, double slippage {f['slippery']:+.2%}"),
        ("Better than random timing", f["placebo"] >= r["placeboPct"], f"beats {f['placebo']:.0f}% of random schedules (needs {r['placeboPct']}%)"),
        ("Better than just holding", f["sharpe"] > f["holdSharpe"], f"return for risk {f['sharpe']:.2f} against {f['holdSharpe']:.2f}"),
        (
            "Not luck or one coin",
            f["luck"] >= r["luckPct"] and f["oneCoin"] <= r["maxOneCoinSharePct"],
            f"{f['luck']:.0f}% after counting {f['tries']} tries (needs {r['luckPct']}%); " + (f"biggest coin's share of the gains {f['oneCoin']:.0f}%" if f["anyCoinWon"] else "no coin made money"),
        ),
    ]
    out = [{"check": c, "ok": bool(ok), "detail": d} for c, ok, d in checks]
    return ("PASS" if all(c["ok"] for c in out) else "FAIL"), out
