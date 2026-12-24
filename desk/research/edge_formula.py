"""The shared edge formula. Plain arithmetic, standard library only. Paper research: it places nothing.

    stake = min(cap,  1/4  x  trust x edge / swing)      and 0 when the edge after costs is 0 or less
    real only once   proof bankroll >= (ideas tried) / 0.05

- edge:   the average result per 1 risked, after every cost. For a bet at decimal odds d with chance p it is p*d - 1.
- trust:  how much of our own estimate has earned a hearing (0 to 1), learned only from results already graded.
          The rest stays with the market's price. Weak evidence gives 0, and 0 means no bet.
- swing:  the variance of the result per 1 risked (for a bet: d - 1). edge / swing is the Kelly stake.
- proof bankroll: a pretend bankroll that starts at 1 and backs the idea with small fixed stakes. An idea with
          no edge has at most a 1 in c chance of ever multiplying it by c, however often you look
          (EdgeFormula.v, no_edge_rarely_multiplies). So 20 x the number of ideas tried is the pass mark.

The settings below were fixed before any test was run. Changing one is another try and has to be counted.
"""
import math

KELLY_SHARE = 0.25
ALPHA = 0.05
STAKES = (0.01, 0.02, 0.05, 0.1, 0.2, 0.5)  # the proof bankroll's pretend stakes, as shares of the worst loss
MIN_GRADED = 30  # fewer graded results than this: no trust yet


def shrink(estimate: float, error: float) -> float:
    """The part of an estimate that its own uncertainty leaves standing: estimate x (1 - (error/estimate)^2),
    and 0 when the estimate is no bigger than its error or is not above 0."""
    if not (estimate > 0) or not math.isfinite(error) or error >= estimate:
        return 0.0
    return estimate * (1 - (error / estimate) ** 2)


def trust(ours: list, market: list, happened: list, groups: list | None = None) -> float:
    """How far to move from the market's number toward ours, from graded results. Fits
    happened - market = trust x (ours - market), then shrinks that slope by its own error. `groups` marks results
    that share a cause (the same night, the same month), so that they count as one piece of evidence."""
    rows = [(q - m, y - m) for q, m, y in zip(ours, market, happened, strict=True)]
    xx = sum(x * x for x, _ in rows)
    if len(rows) < MIN_GRADED or xx <= 0:
        return 0.0
    slope = sum(x * y for x, y in rows) / xx
    sums: dict = {}
    for g, (x, y) in zip(groups if groups is not None else range(len(rows)), rows, strict=True):
        sums[g] = sums.get(g, 0.0) + x * (y - slope * x)
    if len(sums) < 3:
        return 0.0
    error = math.sqrt(sum(s * s for s in sums.values()) * len(sums) / (len(sums) - 1)) / xx
    return min(1.0, shrink(slope, error))


def blend(ours: float, market: float, weight: float) -> float:
    return market + weight * (ours - market)


def stake(edge: float, swing: float, cap: float) -> float:
    """Share of the bankroll to risk. Never above `cap`: the desk's own limit always wins."""
    if not (edge > 0) or not (swing > 0) or not math.isfinite(edge + swing):
        return 0.0
    return min(cap, KELLY_SHARE * edge / swing)


def bet_stake(chance: float, dec: float, cap: float) -> float:
    return stake(chance * dec - 1, dec - 1, cap)


def average_and_error(groups: dict) -> tuple:
    """The average result and its error, with each group (a day, a month) as one piece of evidence."""
    n = sum(len(v) for v in groups.values())
    if n < MIN_GRADED or len(groups) < 3:
        return 0.0, math.inf
    mean = sum(sum(v) for v in groups.values()) / n
    total = sum(sum(x - mean for x in v) ** 2 for v in groups.values())
    return mean, math.sqrt(total * len(groups) / (len(groups) - 1)) / n


def proof_bankroll(steps: list, worst: float = 1.0) -> dict:
    """`steps`: results per 1 risked, in time order, one a step; bets that overlap in time must be averaged into one
    step first. `worst`: the most one step can lose. Returns the bankroll now and the highest it ever stood."""
    each = [1.0] * len(STAKES)
    peak = now = 1.0
    for r in steps:
        each = [max(0.0, w * (1 + s / worst * r)) for w, s in zip(each, STAKES, strict=True)]
        now = sum(each) / len(each)
        peak = max(peak, now)
    return {"now": now, "peak": peak, "steps": len(steps)}


def pass_mark(ideas_tried: int) -> float:
    return max(1, ideas_tried) / ALPHA


def drop_power(results: list, share: float) -> float:
    """If the future looks like `results`, the chance of EVER falling to a share x of the start is at most x to
    this power, staking `share` each time. 0 means no such protection."""
    def pain(k):
        total = 0.0
        for r in results:
            g = 1 + share * r
            if g <= 0:
                return math.inf
            total += g ** -k
        return total / len(results)
    if not results or share <= 0 or pain(1e-3) >= 1:
        return 0.0
    lo, hi = 1e-3, 1.0
    while pain(hi) <= 1 and hi < 512:
        lo, hi = hi, hi * 2
    for _ in range(50):
        mid = (lo + hi) / 2
        lo, hi = (mid, hi) if pain(mid) <= 1 else (lo, mid)
    return lo
