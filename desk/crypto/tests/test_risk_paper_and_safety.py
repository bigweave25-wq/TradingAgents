"""Parts 2, 3, 7, 8, 9 and 10, and the promise that nothing here can trade."""

import ast
import json
import math
from pathlib import Path

import pandas as pd
import pytest
from conftest import START, made_up
from crypto import anomalies, backtest, news, notify, paper, report, research, risk, settings, strategies
from crypto.store import HOUR, Store

FOLDER = Path(risk.__file__).parent


def attached(order, exposure, daily_pnl):
    """The attached risk_check, word for word."""
    if daily_pnl <= -200:
        return False
    if order > 500:
        return False
    if exposure + order > 3000:
        return False
    return True


def test_the_limits_match_the_attached_function():
    for order in (1, 250, 499.99, 500, 500.01, 900):
        for exposure in (0, 1000, 2500, 2500.01, 2999, 3500):
            for pnl in (500, 0, -199.99, -200, -1000):
                assert risk.risk_check(order, exposure, pnl) == attached(order, exposure, pnl), (order, exposure, pnl)


def test_the_gaps_in_the_attached_function_are_closed():
    assert attached(-500, 0, 0) and attached(100, 0, math.nan) and attached(100, -9000, 0)  # What it let through.
    for bad in ((-500, 0, 0), (0, 0, 0), (100, 0, math.nan), (100, -9000, 0), (None, 0, 0), (100, None, 0), (100, 0, None), (math.inf, 0, 0), (True, 0, 0), ("5", 0, 0)):
        assert not risk.risk_check(*bad), bad


def test_selling_what_you_hold_is_never_blocked():
    assert not attached(800, 2800, -300)
    assert risk.risk_check(800, 2800, -300, reducing=True, held=800)
    assert not risk.risk_check(900, 2800, 0, reducing=True, held=800)
    assert not risk.risk_check(100, 0, 0, reducing=True, held=0)


def test_risk_depends_on_nothing_else_in_the_desk():
    names = [n for x in ast.walk(ast.parse((FOLDER / "risk.py").read_text())) if isinstance(x, (ast.Import, ast.ImportFrom)) for n in [getattr(x, "module", None) or x.names[0].name]]
    assert names == ["math"]


def test_no_order_code_and_no_keys_anywhere_in_the_folder():
    banned = ("create_order", "createorder", "create_market", "create_limit", "place_order", "submit_order", "cancel_order", "edit_order", "privatepost", "private_post", "withdraw", "sandbox")
    for path in FOLDER.glob("*.py"):
        text = path.read_text().lower()
        for word in banned:
            assert word not in text, f"{path.name} mentions {word}"
        tree = ast.parse(path.read_text())
        assert "crypto_desk" not in path.name
        for node in ast.walk(tree):
            if isinstance(node, ast.Assign):
                for t in node.targets:
                    assert not (isinstance(t, ast.Attribute) and t.attr in ("apiKey", "secret", "password")), path.name


def test_the_desk_ships_switched_off():
    c = settings.load()
    assert c["enabled"] is False and c["telegram"]["enabled"] is False
    assert c["paper"].get("unproven", []) == []


def test_paper_trades_match_the_backtest(store, config):
    config["paper"]["startingCash"] = 1e9
    config["symbols"] = ["BTC/USD"]
    bars = research.load_bars(store, config)
    b = bars["BTC/USD"]
    begin = int(b.index[24 * 400])
    store.db.execute("INSERT INTO paper_state VALUES ('account', ?)", [json.dumps({"cash": 1e9, "held": {}, "last": begin, "dayOpen": 1e9, "equity": 1e9})])
    out = paper.step(store, config, {"H3": "UNPROVEN"})
    fills = store.db.execute("SELECT ts, side, price FROM paper_fills ORDER BY ts, side DESC").fetchall()
    r = backtest.run(b, strategies.BY_ID["H3"].rule(b, strategies.BY_ID["H3"].params), 0.008, 0.0005).trades
    r = r[(r["entry_ts"] > begin + HOUR) & ~r["open_at_end"]]
    buys = [f for f in fills if f[1] == "buy"]
    assert len(buys) > 5
    assert {f[0] for f in buys} >= set(r["entry_ts"]) and {f[0] for f in fills if f[1] == "sell"} >= set(r["exit_ts"])
    for ts, side, price in buys:
        assert price == pytest.approx(b.at[ts, "open"] * 1.0005)
    again = paper.step(store, config, {"H3": "UNPROVEN"})
    assert again["cash"] == out["cash"] and store.one("SELECT count(*) FROM paper_fills")[0] == len(fills)


def test_the_paper_account_obeys_the_risk_limits(store, config):
    config["paper"]["orderDollars"] = 600
    begin = START + 24 * 400 * HOUR
    store.db.execute("INSERT INTO paper_state VALUES ('account', ?)", [json.dumps({"cash": 3000, "held": {}, "last": begin, "dayOpen": 3000, "equity": 3000})])
    paper.step(store, config, {"H5": "UNPROVEN"})
    assert store.one("SELECT count(*) FROM paper_fills")[0] == 0
    assert "over the $500 order limit" in store.one("SELECT reason FROM paper_refusals LIMIT 1")[0]


def test_nothing_that_failed_is_paper_traded(store, config):
    research.run_all(store, config, log=lambda *_: None)
    assert paper.eligible(store, config) == {}
    out = paper.step(store, config)
    assert out["cash"] == config["paper"]["startingCash"] and not out["held"]


def test_a_volume_spike_is_flagged_and_uses_only_the_past():
    s, df = Store(), made_up(24 * 60, 5)
    df.loc[1000, "volume"] = 1e6
    s.save_bars("a", "BTC/USD", df)
    b = s.bars("BTC/USD")
    found = anomalies.find(b, pd.DataFrame({"ts": [], "rate": []}))
    assert START + 1000 * HOUR in set(found["ts"])
    early = anomalies.find(b.iloc[:1001], pd.DataFrame({"ts": [], "rate": []}))
    assert early["ts"].tolist() == found.loc[found["ts"] <= START + 1000 * HOUR, "ts"].tolist()


FEED = b"""<rss><channel>
<item><title>Bitcoin &lt;b&gt;surges&lt;/b&gt; to record on ETF inflows</title><link>https://a.com/1</link><pubDate>Wed</pubDate></item>
<item><title>Exchange hacked, Solana plunges</title><link>https://a.com/2</link></item>
<item><title>Bad link</title><link>javascript:alert(1)</link></item></channel></rss>"""


def test_headlines_are_scored_cleaned_and_tied_to_coins():
    items = news.parse(FEED, "a.com")
    assert [(i["title"], i["score"], i["coins"]) for i in items] == [
        ("Bitcoin surges to record on ETF inflows", 3, "BTC/USD"),
        ("Exchange hacked, Solana plunges", -2, "SOL/USD"),
    ]
    with pytest.raises(ValueError):
        news.parse(b'<!DOCTYPE x [<!ENTITY a "b">]>' + FEED, "a.com")


def test_a_headline_counts_only_from_when_it_was_first_seen():
    s = Store()
    s.db.execute("INSERT INTO news VALUES ('l', 'a', 'Bitcoin surges', '', ?, 1, 'BTC/USD')", [START])
    assert news.mood(s, START - 1)["headlines"] == 0 and news.mood(s, START)["headlines"] == 1


def test_telegram_stays_silent_until_switched_on_and_never_leaks_the_token():
    c = settings.load()
    env = {"CRYPTO_DESK_TELEGRAM": "on", "TELEGRAM_BOT_TOKEN": "SECRET", "TELEGRAM_CHAT_ID": "1"}

    def boom(req, timeout):
        raise OSError(req.full_url)

    assert notify.send("x", c, env, boom) == "off"
    c["enabled"] = c["telegram"]["enabled"] = True
    assert notify.send("x", c, {}, boom) == "off"
    assert notify.send("x", c, env | {"TELEGRAM_BOT_TOKEN": ""}, boom) == "no bot set"
    assert notify.send("x", c, env, boom) == "failed"


def test_the_report_repeats_what_is_on_file(store, config):
    assert "No idea has been tested yet" in report.build(store, config, START)
    out = research.run_all(store, config, log=lambda *_: None)
    paper.step(store, config)
    text = report.build(store, config)
    assert "0 of 6 ideas passed" in text and "holding cash" in text and "Prices are behind" in text
    for r in out["results"]:
        assert f"{r['metrics']['avgNetPct']:+.2f}% a trade" in text
