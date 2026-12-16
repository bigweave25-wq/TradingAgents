import json
import os

from quant import score
from quant.state import read_json


def test_score_output_shape(state, bars, tmp_path):
    out = str(tmp_path / "picks.json")
    res = score.run(bars[0], state, out=out, top=4, log=lambda *a: None)
    on_disk = json.load(open(out))
    assert on_disk == res
    for k in ("version", "status", "trained_through", "session", "picks", "shadow_picks"):
        assert k in res
    assert res["session"] == bars[1]["dates"][-1]
    assert 0 < len(res["picks"]) <= 4 and 0 < len(res["shadow_picks"]) <= 4
    assert res["shadow"]["version"] == 2
    scores = [p["predicted_r"] for p in res["picks"]]
    assert scores == sorted(scores, reverse=True)
    for p in res["picks"] + res["shadow_picks"]:
        assert p["side"] == "long" and p["entry"] == "next open"
        assert p["stop"] < p["close"] and p["exit"]["name"] and p["exit"]["rule"]
        assert p["tier"] in ("large", "mid", "small", "etf")
        assert p["band"] and p["band_avg_r"] is not None and 0 <= p["band_win"] <= 1
        assert 1 <= len(p["top_reasons"]) <= 3 and {"feature", "contribution"} <= set(p["top_reasons"][0])
    assert os.path.exists(os.path.join(state, "scores", res["session"] + ".json"))
    # The honest numbers the desk's app feed shows: aggregates only, no tickers.
    st = res["stats"]
    assert st["walkForward"]["trades"] > 0 and st["walkForward"]["avgR"] is not None
    assert st["holdout"]["trades"] >= 0 and {"badYearR", "yearsUp", "randomAsGood", "live"} <= set(st)
    assert not any(p["symbol"] in json.dumps(st) for p in res["picks"])


def test_score_on_a_past_date(state, bars):
    d = bars[1]["dates"][-30]
    res = score.run(bars[0], state, date=d, log=lambda *a: None)
    assert res["session"] == d and res["version"] == read_json(os.path.join(state, "champion.json"))["version"]


def test_score_band_is_the_rank_among_the_days_ideas(state, bars):
    """The bands were measured on the walk-forward fits' scores; the live formula is another fit, whose raw
    scores can sit anywhere. A pick's band is its rank among the day's ideas, so shifting every score of
    the live formula (here by -100R) cannot move the day's best idea out of the top band."""
    from quant.state import write_json

    path = os.path.join(state, "champion.json")
    champ = read_json(path)
    champ["b"] -= 100.0
    write_json(path, champ)
    res = score.run(bars[0], state, top=3, log=lambda *a: None)
    top = res["picks"][0]
    assert top["day_rank"] == 1.0 and top["band"] == "top 1%"
    band = {b["band"]: b for b in champ["bands"]}["top 1%"]
    assert top["band_avg_r"] == band["avg_R"] and band["pct_from"] == 0.99
    assert all(p["day_rank"] <= top["day_rank"] for p in res["picks"])
