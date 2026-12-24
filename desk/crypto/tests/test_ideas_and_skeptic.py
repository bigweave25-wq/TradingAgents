"""Parts 4 and 6: no rule sees the future, and the skeptic catches what it is there to catch."""

import numpy as np
import pandas as pd
import pytest
from crypto import backtest, research, strategies, validate
from crypto.store import HOUR


@pytest.mark.parametrize("idea", strategies.IDEAS, ids=lambda i: i.id)
def test_changing_the_future_never_changes_a_past_answer(idea, store, config):
    b = research.load_bars(store, config)["BTC/USD"]
    cut = 24 * 500 + 7
    changed = b.copy()
    cols = ["open", "high", "low", "close", "volume", "funding"]
    changed.loc[changed.index[cut:], cols] = changed.loc[changed.index[cut:], cols] * 3
    for params in [idea.params, *idea.variants]:
        a, c = idea.rule(b, params), idea.rule(changed, params)
        assert a.iloc[:cut].equals(c.iloc[:cut])
    assert research.peek_test(idea, idea.params, {"BTC/USD": b}) == 0


@pytest.mark.parametrize("idea", strategies.IDEAS, ids=lambda i: i.id)
def test_two_separate_programs_make_the_same_trades(idea, store, config):
    bars = research.load_bars(store, config)
    for symbol, b in bars.items():
        rates = list(store.funding(symbol).itertuples(index=False, name=None))
        for params in [idea.params, *idea.variants]:
            ours = research.as_tuples(backtest.run(b, idea.rule(b, params), 0.008, 0.001).trades)
            theirs = validate.replay(validate.Bars(store, symbol), idea.id, params, rates, 0.008, 0.001)
            assert ours, f"{idea.id} {params} never traded, so nothing was compared"
            assert validate.compare(ours, theirs) == []


def test_a_rule_that_peeks_is_caught(store, config):
    b = research.load_bars(store, config)["BTC/USD"]
    cheat = strategies.Idea("X", "", "", "", "", {}, [], lambda bars, p: bars["close"].shift(-1) > bars["close"])
    assert research.peek_test(cheat, {}, {"BTC/USD": b}) > 0


def test_a_wrong_fill_is_caught():
    a = [(1, 2, 0.01), (3, 4, 0.02)]
    assert validate.compare(a, a) == []
    assert validate.compare(a, [(1, 2, 0.01), (3, 4, 0.02001)])
    assert validate.compare(a, a[:1])


GOOD = dict(
    mismatches=0, trades=300, peeks=0, cuts=12, months=60, avg=0.01, floor=0.002, dev=0.01, holdout=0.01,
    variantsPositive=100, late=0.01, slippery=0.01, placebo=99, sharpe=1.5, holdSharpe=0.8, luck=99, tries=31, oneCoin=30, anyCoinWon=True,
)


def test_one_bad_answer_is_enough_to_fail():
    assert validate.judge(GOOD)[0] == "PASS"
    for change in (
        {"mismatches": 1}, {"peeks": 1}, {"trades": 99}, {"months": 23}, {"avg": -0.01}, {"floor": -0.001},
        {"dev": -0.01}, {"holdout": -0.01}, {"variantsPositive": 50}, {"late": -0.01}, {"slippery": -0.01},
        {"placebo": 90}, {"sharpe": 0.7}, {"luck": 90}, {"oneCoin": 80},
    ):
        verdict, checks = validate.judge(GOOD | change)
        assert verdict == "FAIL" and sum(not c["ok"] for c in checks) == 1, change


def test_more_tries_make_the_luck_test_harder():
    days = np.random.default_rng(1).normal(0.0012, 0.02, 1500)
    scores = [validate.luck(days, n) for n in (2, 30, 1000)]
    assert scores[0] > scores[1] > scores[2]


def test_worthless_ideas_do_not_pass_the_luck_test():
    rng, passed = np.random.default_rng(2), 0
    for _ in range(40):
        tries = rng.normal(0, 0.02, (30, 1200))
        sharpes = tries.mean(1) / tries.std(1) * 365**0.5
        passed += validate.luck(tries[sharpes.argmax()], 30) >= 95
    assert passed <= 4


def test_a_real_edge_can_pass_the_luck_test():
    days = np.random.default_rng(4).normal(0.002, 0.02, 2900)
    assert validate.luck(days, 31) >= 95


def test_every_try_is_logged_even_one_that_cannot_run(store, config):
    store.db.execute("DELETE FROM funding")
    out = research.run_all(store, config, log=lambda *_: None)
    log = store.experiments()
    assert len(log) == sum(1 + len(i.variants) for i in strategies.IDEAS) == out["tries"]
    assert {e["status"] for e in log if e["idea"] == "H4"} == {"skipped"}
    assert all(e["verdict"] for e in log)
    research.run_all(store, config, log=lambda *_: None)
    assert len(store.experiments()) == 2 * len(log) and store.tries() == len(log)


def test_made_up_prices_give_no_passes_and_no_mismatches(store, config):
    out = research.run_all(store, config, log=lambda *_: None)
    assert [r["verdict"] for r in out["results"]] == ["FAIL"] * 6
    assert all(r["metrics"]["facts"]["mismatches"] == 0 for r in out["results"])


def test_the_snippet_runs_as_sent(store):
    b = store.bars("BTC/USD")
    df = b[b["real"]].reset_index()
    df["return"] = df["close"].pct_change()
    signal = df["return"] < -0.02
    results = (df["open"].shift(-5) / df["open"].shift(-1) - 1)[signal].dropna()
    got = research.snippet(store)["whole history"]
    assert got["events"] == len(results)
    assert got["averagePct"] == pytest.approx(100 * results.mean(), abs=1e-4)


def test_a_day_counts_only_once_it_is_over():
    b = pd.DataFrame(
        {"high": 1.0, "low": 1.0, "close": np.arange(30.0)}, index=pd.Index(np.arange(30) * HOUR, name="ts")
    )
    d = strategies.daily(b)
    assert list(d.index) == [23 * HOUR] and d["close"].iloc[0] == 23
