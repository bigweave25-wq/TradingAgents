# The quant desk (`desk/quant`)

A stock-picking formula that tries to improve itself every week from the historical bars, and is only
allowed to change when the change proves itself on data it never saw. Plain Python (numpy, pandas, numba,
scipy); no AI model is involved anywhere in it.

**What it does, in one paragraph.** Every day, for every liquid US stock where one of 24 published entry
setups fired at the close, the formula predicts the trade's result in R (profit or loss in units of the
risk taken), and the top few become long ideas for the next open, each with a stop and an exit rule. Once
a week `improve` tries up to 12 changes to the formula (add a feature, drop one, another exit, another
ridge strength, more or fewer picks a day). Each change is judged the way the current formula is judged,
on years it was never fitted on, and must pass six gates. A change that passes is watched in shadow and
takes over only once its live picks clearly earn more than the champion's. A champion whose live picks fall below what its history
allows is benched and the previous one restored. Every try is written down forever, and the more tries
have been made, the higher the bar for the next one.

**The honest starting point.** The research formula this begins with (version 1, status _unproven_) made
money on the years it never saw (2019 to 2025: about +0.4R a trade over ~1,600 trades with the top 3 a
day), but beat random picks on the same days only weakly, and its most recent 12 months were roughly
flat. A bad made-up year (5th percentile of the Monte Carlo) is a loss. So it does not pass its own
gates; it is in use only because nothing better has proven itself yet.

## Run it

From `desk/`, with the research packages installed (`pip install -r quant/requirements.txt`):

```bash
export DESK_OFFLINE_BARS=/path/to/bars      # daily/<SYM>.json and universe.json (or pass --bars)
python -m quant improve --state data/quant  # weekly: bootstrap (first time), shadow, drift, challengers
python -m quant score   --state data/quant --out picks.json            # the latest session's picks
python -m quant score   --state data/quant --date 2026-11-02 --top 5   # a past session
python -m quant library --state data/quant  # every feature and its status
python -m pytest quant/tests                # the test suite (synthetic data, ~10 s)
```

`desk/data/` is git-ignored, so `data/quant` keeps the state out of the repository. Bars are licensed
data: never commit them, or anything in `cache/`.

**On GitHub Actions** (`.github/workflows/quant.yml`) the state is `desk/quant-state` and the bars
`desk/quant-bars` (both git-ignored), and `score --out quant-state/picks.json` writes the file the desk's
morning scan reads (`quant.picksPath` in `desk/config/desk.json`; the desk reads `report.md` beside it for
the weekly report). Saturday 06:41 UTC runs `improve` then `score` on freshly fetched bars; Tuesday to
Saturday 01:19 UTC runs `score` after a short bar update (`.github/scripts/quant-bars.py`). Between runs
the state (without `cache/`) and the bars are cached only encrypted with `LEDGER_BACKUP_PASSPHRASE`, and
the state is backed up weekly as an encrypted artifact, so `tries.jsonl` is never quietly reset. Each
`score` output also carries `stats`: the champion's walk-forward, holdout, Monte Carlo, random-pick and
live numbers (aggregates only) for the desk's app feed. How the desk records and grades the picks (in
shadow by default): desk/README.md, "Quinn, the quant desk".

- `improve --max-tries N` (default 12) caps the challengers per run. `--only add:clv10,exit:chand` tries
  exactly those (for diagnosis; they still count as tries).
- **Tries made elsewhere are not counted.** A local run with its own `--state` (as above) writes its own
  `tries.jsonl`, which the weekly run never sees. Looking at challengers locally on the same years and
  then sending the best one to the weekly run uses up tries the weekly deflated Sharpe ratio does not
  know about: do the looking in the weekly run, or treat its bar as too low by that many tries.
- On the full market (1,524 symbols, 2016 to 2026, 1.77 million candidate ideas) a first run takes about
  80 seconds and 3.3 GB of memory on 4 cores; later runs reuse `<state>/cache` (about 25 seconds, 1.6 GB).
  The cache is keyed by a hash of the bars and replaced when they change; `score` takes about 2 seconds.

### The state folder

| file                    | what it is                                                                                                                                                                                                                                                                                                                                                                                                             |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `champion.json`         | the formula in use: recipe (features, exit, ridge strength, picks a day), standardization means and SDs, weights, the median and clip points of each feature, `trained_through`, version, status, its walk-forward, holdout, Monte Carlo and random-pick numbers, the within-day score rank bands (rank -> realized average R and win rate on unseen years), and the drift floors and how many live blocks were judged |
| `shadow.json`           | a challenger that passed every gate, on trial                                                                                                                                                                                                                                                                                                                                                                          |
| `previous.json`         | the champion before the last change (for rollback)                                                                                                                                                                                                                                                                                                                                                                     |
| `benched.json`          | the last champion benched by the drift check                                                                                                                                                                                                                                                                                                                                                                           |
| `blacklist.json`        | every benched recipe, kept out of the challengers for 252 sessions of new bars                                                                                                                                                                                                                                                                                                                                         |
| `tries.jsonl`           | every challenger ever tried, with all its numbers and gate results, written as each is judged, and a line for each new shadow. Append-only: each line carries a hash of the line before, and the run stops if a past line was edited                                                                                                                                                                                   |
| `library.json`          | feature try counts and retirements                                                                                                                                                                                                                                                                                                                                                                                     |
| `report.md`             | the latest run in plain English                                                                                                                                                                                                                                                                                                                                                                                        |
| `scores/<session>.json` | each `score` output                                                                                                                                                                                                                                                                                                                                                                                                    |
| `cache/`                | parsed bars, feature values, trade outcomes (safe to delete)                                                                                                                                                                                                                                                                                                                                                           |

Champion status: `unproven` (the research formula, never through the gates), `proven` (passed the gates and
its shadow trial), `benched` (failed the drift check with no previous formula to restore: do not trade it).

### `score` output

```json
{"version": 1, "status": "unproven", "trained_through": "2026-12-15", "session": "2026-12-15",
 "picks": [{"symbol": "XYZ", "side": "long", "predicted_r": 0.41, "day_rank": 1.0, "band": "top 1%", "band_avg_r": -0.08,
            "band_win": 0.26, "entry": "next open", "close": 52.1, "atr20": 1.9, "stop": 48.3,
            "exit": {"name": "donch", "rule": "stop 2 ATR below the entry; out at the close when ..."},
            "tier": "mid", "top_reasons": [{"feature": "atrp", "contribution": 0.12}, ...]}],
 "shadow": null, "shadow_picks": []}
```

Only liquid names (price >= $5, 50-day average dollar volume >= $5M) where at least one of the 24 entry
signals fired are scored: the formula was only ever trained on such ideas. `stop` = the session's close
minus k x ATR20 for the exit (k = 2 for donch, chand, half_be, fixed10). `band` says what scores like this
one's rank among the day's ideas did on unseen years (`day_rank`: 1 = the day's best idea, 0 = its worst;
a rank, because a raw score from one fit means nothing against another fit's scores). `top_reasons` are the three largest feature contributions (weight x standardized
value). Shadow picks are listed apart and are not for trading.

## How a change has to prove itself

**Walk-forward.** Training starts in the first January after a warm-up year (2017 for the desk's bars).
Each test year from two years later (2019) is scored by a fit on every earlier trade (the window only
grows), and the year's top k ideas a day are booked: entry at the next open, one open trade per stock,
costs of 10/15/25/5 bps a side for large/mid/small/ETF plus 10 bps at the open. The last 12 months are
the **holdout** and are never in a walk-forward fit.

**No peeking.** A feature on day t uses bars up to the close of day t only (the tests alter every bar after
t and check that no feature value up to t changes). A training trade counts only if it had already ended
before the test window starts (purge: trades still open at the boundary, up to the exit's 120-day max
hold, are left out). The median that fills a missing value and the 0.5% / 99.5% clip points of each
feature come only from that fit's own training window.

**The six gates** (all required):

1. **Earns more than the champion over the same years**: the challenger's TOTAL net R a month minus the
   champion's (each trade at the same fixed risk), month by month over the walk-forward; t >= 2 (months
   are the unit, so one wild day can't fake it). Totals, not the average R per trade: top 2 a day out of
   the same top 3 always has the higher average when the ranking has any skill, while earning less in
   all. Totals do not charge for capital tied up: a longer exit or more picks a day assume the desk can
   take every pick at full risk (its Risk Desk caps open positions).
2. **A bad year is still a winning year**: 1,000 made-up years, each 12 consecutive walk-forward months
   (a circular block bootstrap with 12-month blocks: a bad stretch stays together, as it did in the real
   record), each trade's R spread over the days it was open; the 5th percentile total must be above 0R.
   Drawing the 12 months one at a time would hide how long bad patches last and make a bad year look far
   milder than the record (on the research formula: +8R against a real 5th percentile of about -34R).
3. **Not luck**: each pick against the average of a random idea from the same candidate pool (an entry
   signal fired, liquid) in the same size tier on the same day, so costs and the pool match; the excess
   averaged month by month, and the one-sided, month-clustered p-value that random does as well must be
   at most 0.05. (The pool does not leave out stocks a random picker would still be holding.)
4. **Survives double costs**: still above 0R a trade with every trade's costs doubled.
5. **The holdout agrees**: the last 12 months, looked at only here, average at least the champion's
   holdout result, and above 0R.
6. **Deflated Sharpe ratio >= 0.95** (Bailey & Lopez de Prado 2014) on the monthly improvement, with the
   number of trials = every try in `tries.jsonl`, every try this run plans, and 20 for the research's own
   comparisons on the same years (9 exits x top 3 or top 10 a day, the sizing ladder and the exit router),
   and the spread of results across tries taken from the ledger (never less than pure luck would give).
   Over 7 years of months that needs roughly t >= 3.4 with 12 tries ever, 4.3 with 100 and 5 with 1,000.
   Every try makes the next one harder. Each try is written to `tries.jsonl` the moment it is judged, so a
   run that crashes or times out later still counts it; add and drop tries also record the feature's code
   fingerprint, so an edited feature is seen as the same name with new code.

**Shadow, then champion.** The best passing challenger becomes `shadow.json`, fitted on everything so far.
Each later `improve` replays both formulas on the days since (neither was fitted on them), but only the
days whose picks' trades have ENDED under both exits (signal day at most the longer exit's max hold
before the last bar): judging the trades that happen to have settled would favour a quick exit over a
trend exit, whose settled recent trades are mostly its stop-outs while its winners still run. It compares
total R a month, months as the unit. After at least 20 such days, 40 shadow picks and 3 months, it takes
over when it beats the champion with a one-sided p-value of 0.0075 or less, and is dropped when it is that
clearly worse; it expires after 250 such days. The small p-value is because the same shadow is looked at
every week: simulated, the chance of promoting a shadow no better than the champion stays near 5% over a
whole trial of weekly looks. The old champion is kept as `previous.json`. Only a promoted shadow is
`proven`, the one status the desk may alert on, so this step is deliberately hard to pass.

**Drift check and rollback.** The champion's live picks whose trades have ended whatever the exit did, in
blocks of 60 in time order. Each block is judged once, the week it is complete: block k against the
alpha_k quantile of the averages of 60 consecutive walk-forward trades (every window, so clustered bad
patches are allowed for), with alpha_k = 5% x 6 / (pi^2 k^2) (3.0% for the first block, 0.76% for the
second, ...). The budgets add up to 5% over every block ever judged, so weekly looks cannot pile up false
alarms on a champion that is as good as its record. A block below its floor benches the champion and
restores `previous.json` (or, with no previous, it stays in place marked `benched`); the benched recipe
goes into `blacklist.json` and is not a challenger again for 252 sessions of new bars (the same
walk-forward evidence would pass it straight back). Both are said in `report.md`. Detection waits for
trades to end: with donch (up to 120 sessions) a block is judged some six months after its picks.

**Weekly review, monthly upgrades.** Every week `improve` still tries and logs challengers, watches the
shadow and checks the champion for drift. But the formula in use changes (a shadow promoted to champion, the
yearly refit adopted) at most once per 28 days (`cadence.py`, kept in `cadence.json` in the state folder: the
date, kind and version of the last change). A shadow that qualifies early stays a shadow and `report.md` says
"would promote on <date>"; it is promoted at the first weekly run on or after that day, if it still
qualifies at that look. A drift rollback to the previous champion is always allowed (it reduces risk): the
report notes when it overrides the limit, and it starts the next 28 days.

**Versions.** A new shadow's version is one above every version ever recorded (the formula files,
`blacklist.json`, and every version named in `tries.jsonl`, where each new shadow is also logged), so
`quant@vN` in the desk's ledger always means one formula.

**Refits.** Refitting the same recipe on newer data is what the walk-forward already tests (it refits
every year), so the champion's weights are refitted once a year automatically (not while a shadow is on
trial); its live record restarts then. The `refit` challenger is still tried and logged; it always ties
the champion in the walk-forward and so never passes.

**The rotation.** Possible challengers: refit; add each candidate feature; drop each champion feature;
switch the exit (half_be, chand, donch, fixed10); ridge strength x0.3 or x3; top 2, 3 or 5 a day. Each run
takes the least-tried ones against the current champion, a mix of each kind, ties broken by a shuffle
seeded by the run count. A candidate feature that fails its add test 3 times is retired.

## The feature library (`library.py`)

55 features: the research formula's 44 (the 24 entry signals as 0/1, 17 context features such as distance
to the 50/200-day averages, RSI, ADX, relative volume, momentum ranks, ATR%, the SPY trend; the mid and
small size tiers; how many signals fired) and 11 candidates with a research basis: relative strength vs SPY
over 3/6/12 months, distance to the 52-week high, a post-earnings-gap proxy (a 4%+ gap on 2x volume in the
last 20 days), volatility-scaled momentum, turnover change, 5-day reversal vs the market, consecutive up
days, close location value over 10 days, and the largest daily return of the month.

**Adding a feature is one function** in `library.py` (or any module imported before the run):

```python
@feature("my_idea", basis="Author (year): why it should predict returns")
def my_idea(ind):
    return ind.C / ind.sma(20) - 1   # days x symbols; row t may use bars up to the close of day t only
```

`ind` gives the bars (`ind.O`, `ind.H`, `ind.L`, `ind.C`, `ind.V`: one column per symbol) and cached helpers
(`ind.sma(n)`, `ind.ema(n)`, `ind.rsi(n)`, `ind.atr`, `ind.rvol`, `ind.spy`, `ind.broadcast(series)`, ...).
True/False becomes 1/0; missing values get the median. Then run `python -m pytest quant/tests` (the
look-ahead test checks the new feature) and the next `improve` run tries it in turn.

## Files

`data.py` (bars -> panel), `features.py` (indicators and the 24 signals), `library.py` (the features),
`outcomes.py` (the exit simulator), `lab.py` (candidate rows, prepared features, outcomes, calendar, purged
Gram sums), `model.py` (ridge), `evaluate.py` (walk-forward, Monte Carlo, gates, deflated Sharpe ratio,
live replay), `improve.py`, `cadence.py` (the 28-day upgrade limit), `score.py`, `report.py`, `state.py`, `cli.py`. Without numba the exit simulator
runs as plain Python: correct but far too slow for the full market (a warning says so).

## Limits

- **Survivorship bias**: the universe is today's index members; stocks that were delisted or dropped out
  are missing, which flatters every backtest number here.
- **Long only**, **daily bars** (fills at the open and at stop prices; no intraday path), **costs are
  assumed**, not measured.
- The holdout is the most recent 12 months and moves every week, so over time it overlaps what earlier
  runs saw; it is one gate of six, not a clean lock box. The 2025-12-16 to 2026-12-15 window was also the
  research's lock box.
- A month-clustered t, a bootstrap and a deflated Sharpe ratio reduce the chance of promoting luck; they
  do not remove it. The shadow trial and the drift check are there for what slips through.
