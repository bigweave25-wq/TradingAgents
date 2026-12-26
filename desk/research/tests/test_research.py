"""Synthetic data only: no network, no keys, no market data, no filings."""

import io
import json
import urllib.error
import zipfile

import numpy as np
import pandas as pd
import pytest

from research import common as cm
from research import edgar, fundamentals, survivorship, thirteenf


# ---------------------------------------------------------------- EDGAR

FORM_IDX = """Description:           Quarterly form index
Last Data Received:    March 31, 2026

Form Type   Company Name                                                  CIK         Date Filed  File Name
---------------------------------------------------------------------------------------------------------------
13F-HR      BERKSHIRE HATHAWAY INC                                        1067983     2026-02-14  edgar/data/1067983/0000950123-26-000001.txt
10-K        SOME OTHER CO                                                 111         2026-02-15  edgar/data/111/a.txt
13F-HR      TWO SIGMA INVESTMENTS, LP                                     1179392     2026-02-13  edgar/data/1179392/b.txt
"""

INFO = """<?xml version="1.0"?>
<informationTable xmlns="http://www.sec.gov/edgar/document/thirteenf/informationtable">
 <infoTable><nameOfIssuer>APPLE INC</nameOfIssuer><titleOfClass>COM</titleOfClass><cusip>037833100</cusip>
  <value>1000</value><shrsOrPrnAmt><sshPrnamt>50</sshPrnamt><sshPrnamtType>SH</sshPrnamtType></shrsOrPrnAmt></infoTable>
 <infoTable><nameOfIssuer>APPLE INC</nameOfIssuer><cusip>037833100</cusip><value>500</value>
  <shrsOrPrnAmt><sshPrnamt>25</sshPrnamt><sshPrnamtType>SH</sshPrnamtType></shrsOrPrnAmt><putCall>Put</putCall></infoTable>
 <infoTable><nameOfIssuer>A BOND</nameOfIssuer><cusip>123456AB1</cusip><value>900</value>
  <shrsOrPrnAmt><sshPrnamt>900</sshPrnamt><sshPrnamtType>PRN</sshPrnamtType></shrsOrPrnAmt></infoTable>
</informationTable>"""


def test_form_index_and_infotable_parsing():
    rows = edgar.parse_form_idx(FORM_IDX)
    assert [(r["name"], r["cik"], r["filed"]) for r in rows] == [
        ("BERKSHIRE HATHAWAY INC", 1067983, "2026-02-14"), ("TWO SIGMA INVESTMENTS, LP", 1179392, "2026-02-13")]
    assert edgar.norm_name("Two Sigma Investments, LP").startswith(edgar.norm_name("TWO SIGMA INVESTMENTS"))
    held = edgar.parse_infotable(INFO)
    assert held == [dict(name="APPLE INC", cusip="037833100", value=1000.0, shares=50.0)]  # no put, no bond
    assert edgar.parse_infotable("not xml") == []
    idx = {"directory": {"item": [{"name": "primary_doc.xml", "size": "9"}, {"name": "form13fInfoTable.xml", "size": "99"},
                                  {"name": "x.xml", "size": "50"}]}}
    assert edgar.pick_infotable(idx) == "form13fInfoTable.xml"
    assert edgar.pick_infotable({"directory": {"item": []}}) is None


def test_list_filings_keeps_only_the_form_and_dates():
    sub = {"filings": {"recent": {"form": ["13F-HR", "10-K", "13F-HR", "13F-HR/A"],
                                   "filingDate": ["2024-02-14", "2024-03-01", "2015-05-01", "2024-03-02"],
                                   "reportDate": ["2023-12-31", "", "2015-03-31", "2023-12-31"],
                                   "accessionNumber": ["a", "b", "c", "d"]}, "files": []}}
    out = edgar.list_filings(sub, ("13F-HR",), "2016-01-01")
    assert [(f["acc"], f["filed"]) for f in out] == [("a", "2024-02-14")]


class FakeRes:
    def __init__(self, body: bytes):
        self.body = body

    def read(self):
        return self.body

    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False


def test_edgar_client_user_agent_one_host_and_quiet_errors():
    seen = []

    def opener(req, timeout=0):
        seen.append(req)
        if "missing" in req.full_url:
            raise urllib.error.HTTPError(req.full_url, 404, "secret body", {}, io.BytesIO(b"secret body"))
        return FakeRes(b'{"ok": 1}')

    c = edgar.Client("me@example.org", opener=opener, sleep=lambda s: None)
    assert c.json("https://data.sec.gov/submissions/CIK0000000001.json") == {"ok": 1}
    assert seen[0].headers["User-agent"] == "TradingAgentsResearch me@example.org"
    with pytest.raises(edgar.EdgarError, match="another host"):
        c.get("https://example.com/x")
    with pytest.raises(edgar.EdgarError) as e:
        c.get("https://www.sec.gov/missing")
    assert "secret" not in str(e.value) and "404" in str(e.value)
    assert edgar.Client("", opener=opener, sleep=lambda s: None)._headers["User-Agent"] == "TradingAgentsResearch"


# ---------------------------------------------------------------- 13F signals

IDX = pd.bdate_range("2020-01-01", periods=60)


def filing(fund, filed, hold):
    return dict(fund=fund, filed=filed, report="x", hold=hold)


def test_a_filing_counts_only_from_the_day_after_it_was_filed():
    f = [filing("F", "2020-01-10", {"C1": (100.0, 600.0), "C2": (10.0, 400.0)})]
    count, wsum, adds = thirteenf.build_signals(f, {"C1": "AAA", "C2": "BBB"}, IDX, ["AAA", "BBB"])
    filed_day = IDX.get_loc(pd.Timestamp("2020-01-10"))
    assert count[: filed_day + 1].sum() == 0  # nothing known on the filing day itself
    assert count[filed_day + 1].tolist() == [1, 1]
    assert wsum[filed_day + 1].tolist() == pytest.approx([0.6, 0.4])
    assert adds.sum() == 0  # a fund's first filing has nothing to compare with


def test_adds_new_positions_and_raises_and_the_old_filing_stops_counting():
    f = [filing("F", "2020-01-10", {"C1": (100.0, 500.0), "C2": (10.0, 500.0)}),
         filing("F", "2020-02-10", {"C1": (130.0, 500.0), "C2": (10.0, 400.0), "C3": (5.0, 100.0)})]
    cs = {"C1": "AAA", "C2": "BBB", "C3": "CCC"}
    count, wsum, adds = thirteenf.build_signals(f, cs, IDX, ["AAA", "BBB", "CCC"])
    d1 = IDX.get_loc(pd.Timestamp("2020-01-13"))
    d2 = IDX.get_loc(pd.Timestamp("2020-02-11"))
    assert count[d1].tolist() == [1, 1, 0] and adds[d1].tolist() == [0, 0, 0]
    assert count[d2].tolist() == [1, 1, 1]
    assert adds[d2].tolist() == [1, 0, 1]  # +30% shares, unchanged, new position


def test_symbols_outside_the_map_are_ignored_and_funds_add_up():
    f = [filing("F1", "2020-01-10", {"C1": (1.0, 1.0)}), filing("F2", "2020-01-10", {"C1": (1.0, 1.0), "ZZ": (1.0, 1.0)})]
    count, _, _ = thirteenf.build_signals(f, {"C1": "AAA"}, IDX, ["AAA"])
    assert count[-1].tolist() == [2]


def fails_zip(*rows):
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as z:
        z.writestr("cnsfails.txt", "\n".join(["SETTLEMENT DATE|CUSIP|SYMBOL|QUANTITY (FAILS)|DESCRIPTION|PRICE",
                                               *("|".join(r) + "|100|SOME|CO|1.00" for r in rows), "Trailer record count 9"]))
    return buf.getvalue()


def test_fails_files_give_cusip_and_ticker_side_by_side():
    html = ('<a href="/files/data/fails-deliver-data/cnsfails202001a.zip">x</a>'
            '<a href="/files/data/fails-deliver-data/cnsfails202001b_0.zip">y</a><a href="/other.zip">z</a>')
    assert edgar.fails_links(html) == {
        "202001a": "https://www.sec.gov/files/data/fails-deliver-data/cnsfails202001a.zip",
        "202001b": "https://www.sec.gov/files/data/fails-deliver-data/cnsfails202001b_0.zip"}
    assert edgar.parse_fails(fails_zip(("20200102", "037833100", "aapl"), ("20200102", "037833100", ""))) == [
        ("2020-01-02", "037833100", "AAPL")]
    assert edgar.parse_fails(b"not a zip") == []


class FailsCli:
    def __init__(self, files):
        self.files = files

    def get(self, url):
        return "".join(f'<a href="/f/cnsfails{k}.zip">' for k in self.files)

    def raw(self, url):
        return self.files[url[-11:-4]]


def test_load_tickers_reads_the_months_asked_and_stops_on_a_thin_list():
    files = {"201912b": fails_zip(("20191220", "0" * 9, "OLD")), "202001a": fails_zip(("20200103", "1" * 9, "AAA")),
             "202001b": fails_zip(("20200120", "1" * 9, "AAA"), ("20200121", "1" * 9, "BBB"))}
    assert thirteenf.load_tickers(FailsCli(files), "2020-01-01", "2020-02-01") == {
        "1" * 9: {"AAA": ("2020-01-03", "2020-01-20"), "BBB": ("2020-01-21", "2020-01-21")}}
    with pytest.raises(SystemExit):
        thirteenf.load_tickers(FailsCli({**files, "202001b": b"broken"}), "2020-01-01", "2020-02-01")


def test_match_cusips_follows_the_company_not_the_ticker():
    seen = {
        "RENAMED01": {"OLDN": ("2016-01-04", "2021-05-03"), "NEWN": ("2021-05-04", "2026-01-02")},  # renamed: all of it is NEWN
        "FUNDX0001": {"NEWN": ("2019-01-02", "2020-01-02")},  # an unrelated earlier user of the ticker NEWN
        "REORG0002": {"RRR": ("2020-03-02", "2026-01-02")},  # new CUSIP the week the old one stops
        "BEFORE001": {"RRR": ("2016-01-04", "2020-02-25")},
        "SAMECO202": {"SSS": ("2022-01-03", "2026-01-02")},  # same issuer, long gap
        "SAMECO101": {"SSS": ("2016-01-04", "2018-01-02")},
        "ELSEWHERE": {"ZZZ": ("2016-01-04", "2026-01-02")},
    }
    cs, since = thirteenf.match_cusips(seen, ["NEWN", "RRR", "SSS", "NONE"])
    assert cs == {"RENAMED01": "NEWN", "REORG0002": "RRR", "BEFORE001": "RRR", "SAMECO202": "SSS", "SAMECO101": "SSS"}
    assert since == {"NEWN": "2016-01-04", "RRR": "2016-01-04", "SSS": "2016-01-04"}


def test_an_old_and_a_new_cusip_are_one_holding():
    f = [filing("F", "2020-01-10", {"C1": (100.0, 500.0)}), filing("F", "2020-02-10", {"C1": (40.0, 200.0), "C2": (60.0, 300.0)})]
    count, wsum, adds = thirteenf.build_signals(f, {"C1": "AAA", "C2": "AAA"}, IDX, ["AAA"])
    assert count[-1].tolist() == [1] and wsum[-1].tolist() == pytest.approx([1.0])
    assert adds.sum() == 0  # the new CUSIP is not a new position


def test_known_days_waits_when_an_older_cusip_is_missing():
    idx = pd.bdate_range("2020-01-01", periods=300)
    c = pd.DataFrame(1.0, index=idx, columns=["ALL", "LATE", "NEW", "NONE"])
    c.loc[: idx[99], "NEW"] = np.nan
    w = cm.Wide(c, c, c, c, c)
    day = str(idx[100].date())
    k = thirteenf.known_days(w, {"ALL": "2020-01-02", "LATE": day, "NEW": day})
    assert k[5:, 0].all() and not k[:, 3].any()
    assert not k[:100, 2].any() and k[100:, 2].all()  # listed that day: no filing could have held it before
    first = int(np.argmax(k[:, 1]))
    assert idx[first] >= idx[100] + pd.Timedelta(days=140) and k[first:, 1].all()


def test_entries_in_unmatched_stocks_are_on_neither_side_of_the_filter():
    rng = np.random.default_rng(3)
    idx = pd.bdate_range("2019-01-01", periods=900)
    names = [f"S{k}" for k in range(40)] + ["SPY"]
    c = pd.DataFrame(50 * np.exp(np.cumsum(rng.normal(0.001, 0.02, (900, 41)), axis=0)), index=idx, columns=names)
    w = cm.Wide(c.shift(1).fillna(50.0), c * 1.01, c * 0.99, c, c * 0 + 1e7)
    count = np.zeros(c.shape)
    count[:, :20] = 5  # held by 5 funds; the next ten are matched and held by none; the last ten are not matched
    known = np.ones(c.shape, dtype=bool)
    known[:, 30:] = False

    def rows(cnt):
        text = thirteenf.analyze(w, cnt, cnt / 100, cnt, known, "2021-01-01")
        return text, [ln.split() for ln in text if ln.startswith("  day-20 / ")]

    text, got = rows(count)
    assert "STOCKS NOT MATCHED TO A CUSIP: 10 of 40 never, 0 more for part of their history" in text
    ev = cm.base_events(w)
    ev = ev[ev.exit == "day-20"]
    held, none, out = ev[ev.s.isin(names[:20])], ev[ev.s.isin(names[20:30])], ev[ev.s.isin(names[30:40])]
    first = next(r for r in got if "held by 3+" in " ".join(r))
    assert int(first[8]) == len(held) and float(first[9]) == pytest.approx(held.pct.mean(), abs=0.006)
    assert float(first[10]) == pytest.approx(none.pct.mean(), abs=0.006)
    left = next(r for r in got if "matched," in r)
    assert int(left[-2]) == len(out)
    # whatever the count says about a stock that is not matched changes nothing in the filter table
    other = count.copy()
    other[:, 30:40] = 9
    assert rows(other)[1] == got


def test_trades_against_spy_over_the_same_days():
    idx = pd.bdate_range("2020-01-01", periods=400)
    c = pd.DataFrame({"SPY": np.linspace(100.0, 200.0, 400)}, index=idx)
    w = cm.Wide(c, c, c, c, c)
    ev = pd.DataFrame(dict(i=np.arange(300), s="AAA", exit="day-20", pct=5.0, days=20, date=idx[1:301]))
    ev["month"] = ev.date.dt.to_period("M").astype(str)
    want = np.mean([(c.SPY.iloc[k + 20] / c.SPY.iloc[k + 1] - 1) * 100 for k in range(300)])
    line = thirteenf.against_spy(w, ev, "2030-01-01")[2]
    assert line.split()[4:6] == ["+5.00", f"{want:+.2f}"]


def test_resolve_funds_picks_the_cik_with_most_filings():
    class Cli:
        def get(self, url):
            return FORM_IDX

    got = thirteenf.resolve_funds(Cli(), [(2026, 1), (2026, 2)], ["BERKSHIRE HATHAWAY", "NOBODY HERE"])
    assert got == {"BERKSHIRE HATHAWAY": 1067983}


# ---------------------------------------------------------------- fundamentals

def fact(val, end, filed, form="10-K", fp="FY", start=None):
    d = dict(val=val, end=end, filed=filed, form=form, fp=fp)
    d["start"] = start or f"{int(end[:4]) - 1}-{end[5:]}"
    return d


def company(years, ni=100.0, eq=500.0, restated=None):
    ents = {"NetIncomeLoss": [], "StockholdersEquity": [], "OperatingIncomeLoss": [], "Revenues": []}
    for y in years:
        end, filed = f"{y}-12-31", f"{y + 1}-02-20"
        ents["NetIncomeLoss"].append(fact(ni, end, filed))
        ents["StockholdersEquity"].append(fact(eq, end, filed))
        ents["OperatingIncomeLoss"].append(fact(150.0, end, filed))
        ents["Revenues"].append(fact(600.0, end, filed))
    if restated:  # a later filing restating the last year
        y = years[-1]
        ents["NetIncomeLoss"].append(fact(restated, f"{y}-12-31", f"{y + 2}-02-20"))
    return {"facts": {"us-gaap": {k: {"units": {"USD": v}} for k, v in ents.items()},
                      "dei": {"EntityCommonStockSharesOutstanding": {"units": {"shares": [
                          dict(val=10.0, end="x", filed=f"{years[-1] + 1}-02-20", form="10-K")]}}}}}


def test_annual_table_uses_the_first_filing_of_each_year():
    tab = fundamentals.annual_table(company([2018, 2019, 2020, 2021, 2022], restated=-999.0))
    assert len(tab) == 5 and tab.ni.iloc[-1] == 100.0  # the restatement is not used
    assert tab.filed.iloc[-1] == "2023-02-20"
    # quarterly facts and non-10-K forms are ignored
    f = company([2020])
    f["facts"]["us-gaap"]["NetIncomeLoss"]["units"]["USD"].append(fact(1.0, "2020-06-30", "2020-08-01", form="10-Q", fp="Q2"))
    assert len(fundamentals.annual_table(f)) == 1


def test_state_at_waits_for_the_filing_and_needs_five_consecutive_years():
    tab = fundamentals.annual_table(company([2018, 2019, 2020, 2021, 2022]))
    assert fundamentals.state_at(tab, pd.Timestamp("2023-02-20"), 100.0) is None  # filed that very day: not yet
    st = fundamentals.state_at(tab, pd.Timestamp("2023-02-21"), 100.0)
    assert st and st["roe"] == pytest.approx(0.2) and st["opm"] == pytest.approx(0.25) and st["de"] == 0.0
    assert st["pos5"] and st["ey"] == pytest.approx(100.0 / (10.0 * 100.0))
    assert fundamentals.state_at(tab, pd.Timestamp("2022-06-01"), 100.0) is None  # only four years then
    gap = fundamentals.annual_table(company([2016, 2018, 2019, 2020, 2021]))
    assert fundamentals.state_at(gap, pd.Timestamp("2023-01-01"), 100.0) is None  # a missing year


def test_quality_rules():
    good = dict(roe=0.2, opm=0.2, de=0.3, pos5=True, ey=0.05)
    assert fundamentals.passes(good, "quality") and fundamentals.passes(good, "cheap")
    assert not fundamentals.passes({**good, "roe": 0.1}, "quality")
    assert not fundamentals.passes({**good, "de": 0.9}, "quality")
    assert not fundamentals.passes({**good, "pos5": False}, "quality")
    assert fundamentals.passes({**good, "ey": 0.02}, "quality") and not fundamentals.passes({**good, "ey": 0.02}, "cheap")


# ---------------------------------------------------------------- common

def bars(path, vol=1e6, spread=0.5):
    c = np.array(path, dtype=float)
    o = np.concatenate([[c[0]], c[:-1]])
    return o, np.maximum(o, c) + spread, np.minimum(o, c) - spread, c


def test_simulate_stop_target_trail_and_data_end():
    o, h, l, c = bars([100.0] * 30)
    # a stop: the day after entry trades down through the stop
    l = l.copy()
    l[3] = 90.0
    r = cm.simulate(o, h, l, c, 1, 2.0, dict(stop=2.0, days=10))
    assert r[0] < -3.5 and r[1] == 2 and r[3] is False
    # time exit at the close
    o, h, l, c = bars([100.0] * 30)
    r = cm.simulate(o, h, l, c, 1, 2.0, dict(stop=3.0, days=5))
    assert r[1] == 5 and abs(r[0]) < 0.2  # only costs and slippage
    # a winner that runs, then the trail takes it out
    path = [100.0] * 3 + list(np.linspace(100, 130, 20)) + list(np.linspace(130, 110, 7))
    o, h, l, c = bars(path)
    r = cm.simulate(o, h, l, c, 1, 2.0, dict(stop=2.0, trail=3.0, days=29))
    assert r[0] > 10
    # the bars end (a delisting or a halt): the trade closes at the last close seen
    o, h, l, c = bars([100.0] * 30)
    l[12:] = np.nan
    c[12:] = np.nan
    r = cm.simulate(o, h, l, c, 1, 2.0, dict(stop=2.0, days=25))
    assert r[3] is True and r[1] == 10 and abs(r[0]) < 0.3


def synthetic_wide(n=700, seed=1, symbols=("AAA", "BBB", "SPY")):
    idx = pd.bdate_range("2018-01-01", periods=n)
    rng = np.random.default_rng(seed)
    f = {k: {} for k in "OHLCV"}
    for s in symbols:
        c = 50 * np.exp(np.cumsum(rng.normal(0.0008, 0.015, n)))
        o = np.concatenate([[c[0]], c[:-1]])
        f["O"][s], f["C"][s] = o, c
        f["H"][s], f["L"][s] = np.maximum(o, c) * 1.005, np.minimum(o, c) * 0.995
        f["V"][s] = np.full(n, 5e6)
    return cm.Wide(*(pd.DataFrame(f[k], index=idx) for k in "OHLCV"))


def test_base_events_skip_funds_and_are_reproducible():
    w = synthetic_wide()
    e1, e2 = cm.base_events(w), cm.base_events(w)
    assert len(e1) > 0 and e1.equals(e2)
    assert "SPY" not in set(e1.s) and set(e1.exit) == set(cm.EXITS)
    assert (e1.i >= 260).all() and e1.date.notna().all()
    spaced = e1[e1.exit == "day-20"].sort_values("i").groupby("s").i.diff().dropna()
    assert (spaced >= 20).all()


def test_month_gap_detects_a_real_difference_and_not_noise():
    rng = np.random.default_rng(3)
    n = 4000
    df = pd.DataFrame({"pct": rng.normal(0, 3, n), "month": rng.integers(0, 60, n).astype(str)})
    mask = rng.random(n) < 0.5
    g, lo, hi = cm.month_gap(df, mask)
    assert lo < 0 < hi
    df.loc[mask, "pct"] += 2.0
    g, lo, hi = cm.month_gap(df, mask)
    assert g == pytest.approx(2.0, abs=0.3) and lo > 0
    assert np.isnan(cm.month_gap(df, np.ones(n, dtype=bool))[0])


def test_run_sleeve_holds_from_the_day_after_and_pays_costs():
    idx = pd.bdate_range("2020-01-01", periods=10)
    C = pd.DataFrame({"A": [100, 110, 121, 121, 121, 121, 121, 121, 121, 121.0], "B": [100.0] * 10}, index=idx)
    r = cm.run_sleeve(C, {0: ["A"]}, cost=0.001)
    assert r.iloc[0] == 0  # nothing earned on the decision day
    assert r.iloc[1] == pytest.approx(0.10 - 0.001)  # the cost on the day the position starts
    assert r.iloc[2] == pytest.approx(0.10)
    none = cm.run_sleeve(C, {0: []})
    assert none.abs().sum() == 0  # cash earns nothing
    two = cm.run_sleeve(C, {0: ["A", "B"]}, cost=0.0)
    assert two.iloc[1] == pytest.approx(0.05)


def test_recent_quarters_and_settings(monkeypatch):
    assert cm.recent_quarters("2026-12-16", 4) == [(2025, 4), (2026, 1), (2026, 2), (2026, 3)]
    assert cm.recent_quarters("2026-02-01", 2) == [(2025, 3), (2025, 4)]
    monkeypatch.setenv("X_DATE", "2024-13-01")
    with pytest.raises(SystemExit):
        cm.env_date("X_DATE", "2024-01-01")
    monkeypatch.setenv("X_NUM", "abc")
    with pytest.raises(SystemExit):
        cm.env_num("X_NUM", 1, 0, 2)
    assert cm.universe(5) and all(s.isupper() for s in cm.universe(5))


def test_to_wide_aligns_on_spy_and_drops_short_histories():
    def rows(n, start="2020-01-01"):
        return [dict(t=d.strftime("%Y-%m-%dT05:00:00Z"), o=1, h=2, l=0.5, c=1.5, v=10) for d in pd.bdate_range(start, periods=n)]

    w = cm.to_wide({"SPY": rows(400), "AAA": rows(350), "TINY": rows(50)})
    assert list(w.C.columns) == ["SPY", "AAA"] and len(w.idx) == 400
    assert w.C["AAA"].iloc[:350].notna().all()


# ---------------------------------------------------------------- survivorship

def test_inactive_symbols_tries_the_next_host_and_keeps_keys_in_headers():
    seen = []

    def opener(req, timeout=0):
        seen.append(req)
        if "paper-api" in req.full_url:
            raise urllib.error.HTTPError(req.full_url, 401, "no", {}, io.BytesIO(b"no"))
        return FakeRes(json.dumps([{"symbol": "dead"}, {"symbol": "BRK.B"}, {"symbol": "XYZ"}]).encode())

    syms, host = survivorship.inactive_symbols("KEY", "SEC", opener=opener)
    assert syms == ["DEAD", "XYZ"] and host == "api.alpaca.markets"
    assert all("KEY" not in r.full_url and "SEC" not in r.full_url for r in seen)
    with pytest.raises(SystemExit):
        survivorship.inactive_symbols("K", "S", opener=lambda r, timeout=0: (_ for _ in ()).throw(
            urllib.error.HTTPError(r.full_url, 403, "x", {}, io.BytesIO(b""))))


def test_momentum_picks_take_the_strongest_liquid_uptrends():
    n = 400
    idx = pd.bdate_range("2019-01-01", periods=n)
    f = {k: {} for k in "OHLCV"}
    for s, drift in (("UP", 0.004), ("MID", 0.001), ("DOWN", -0.002), ("SPY", 0.0005)):
        c = 50 * np.exp(np.cumsum(np.full(n, drift)))
        for k, v in zip("OHLC", (c, c, c, c)):
            f[k][s] = v
        f["V"][s] = np.full(n, 5e6)
    w = cm.Wide(*(pd.DataFrame(f[k], index=idx) for k in "OHLCV"))
    p = survivorship.momentum_picks(w, [n - 1], top=2)[n - 1]
    assert p == ["UP", "MID"]  # SPY is a fund and DOWN is below its 200-day average


def test_a_task_must_be_named(monkeypatch):
    from research import run

    monkeypatch.setenv("RESEARCH_TASK", "something else")
    with pytest.raises(SystemExit):
        run.main()


def test_the_sec_tasks_need_a_contact_email_before_anything_slow(monkeypatch):
    from research import run

    monkeypatch.setenv("RESEARCH_TASK", "fundamentals")
    for bad in ("", "not an email"):
        monkeypatch.setenv("SEC_CONTACT_EMAIL", bad)
        with pytest.raises(SystemExit, match="SEC_CONTACT_EMAIL"):
            run.main()
    # the survivorship task does not read the SEC, so it does not ask
    monkeypatch.setenv("RESEARCH_TASK", "survivorship")
    monkeypatch.setenv("SEC_CONTACT_EMAIL", "")
    monkeypatch.setenv("RESEARCH_START", "not a date")
    with pytest.raises(SystemExit, match="RESEARCH_START"):
        run.main()


# ---------------------------------------------------------------- gamma (Unusual Whales)

class _FakeRes(io.BytesIO):
    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False


def test_gamma_client_one_host_key_in_header_and_quiet_errors():
    from research import gamma

    seen = []

    def opener(req, timeout=0):
        seen.append(req)
        if "options-volume" in req.full_url:
            raise urllib.error.HTTPError(req.full_url, 402, "secret body text", {}, io.BytesIO(b"plan says no"))
        return _FakeRes(json.dumps({"data": [{"date": "2026-01-05", "call_gamma": "10", "put_gamma": "-4"}]}).encode())

    cli = gamma.Client("k-123", opener=opener, sleep=lambda s: None)
    g = gamma.greek_exposure(cli, "SPY")
    assert g.gex.tolist() == [6.0]
    req = seen[0]
    assert req.get_method() == "GET" and req.host == gamma.HOST
    assert req.get_header("Authorization") == "Bearer k-123" and "k-123" not in req.full_url
    with pytest.raises(SystemExit) as e:
        gamma.options_volume(cli, "AAPL")
    assert "402" in str(e.value) and "plan says no" not in str(e.value) and "k-123" not in str(e.value)
    with pytest.raises(SystemExit):
        gamma.Client("")


def test_gamma_client_retries_busy_answers_then_gives_up():
    from research import gamma

    calls = []

    def opener(req, timeout=0):
        calls.append(1)
        raise urllib.error.HTTPError(req.full_url, 429, "busy", {}, io.BytesIO(b""))

    cli = gamma.Client("k", opener=opener, sleep=lambda s: None)
    with pytest.raises(SystemExit) as e:
        cli.get("/api/stock/SPY/greek-exposure")
    assert len(calls) == 5 and "429" in str(e.value)


def test_flow_share_picks_the_first_pair_of_fields_present():
    from research import gamma

    rows = [{"date": "2026-01-05", "bullish_premium": "300", "bearish_premium": "100", "call_premium": "1"},
            {"date": "2026-01-06", "bullish_premium": "0", "bearish_premium": "0"}]
    s, label = gamma.flow_share(rows)
    assert label == "bullish premium share" and s.tolist() == [0.75]
    s, label = gamma.flow_share([{"date": "2026-01-05", "call_volume": 3, "put_volume": 1}])
    assert label == "call volume share" and s.tolist() == [0.75]
    assert gamma.flow_share([{"date": "2026-01-05", "other": 1}])[1] == ""


def _bars(n=400, seed=3):
    rng = np.random.default_rng(seed)
    idx = pd.bdate_range("2024-01-01", periods=n)
    r = rng.normal(0, 0.01, n)
    c = pd.Series(100 * np.cumprod(1 + r), index=idx)
    return c, c * 1.005, c * 0.995


def test_gamma_frame_has_no_look_ahead_and_finds_a_planted_volatility_link():
    from research import gamma

    c, h, l = _bars()
    # Plant: the day after negative gamma has a wide range; after positive, a narrow one.
    g = pd.Series(np.where(np.arange(len(c)) % 2 == 0, -1.0, 1.0), index=c.index)
    h = h.copy()
    l = l.copy()
    for i in range(1, len(c)):
        width = 0.03 if g.iloc[i - 1] < 0 else 0.005
        h.iloc[i], l.iloc[i] = c.iloc[i] * (1 + width), c.iloc[i] * (1 - width)
    df = gamma.gamma_frame(c, h, l, g)
    # next_ret on day D is the return from D's close to D+1's close.
    d0, d1 = c.index[30], c.index[31]
    assert abs(df.loc[d0, "next_ret"] - (c[d1] / c[d0] - 1) * 100) < 1e-9
    assert df[df.gex < 0].next_range.mean() > df[df.gex > 0].next_range.mean() * 3
    text = "\n".join(gamma.gamma_lines("SPY", df, str(c.index[200].date())))
    assert "negative gamma" in text and "held-out half" in text
    dial = "\n".join(gamma.dial_lines(df))
    assert "half size after negative gamma" in dial and "CAGR" in dial


def test_flow_frame_quintiles_and_report_on_synthetic_stocks():
    from research import gamma

    idx = pd.bdate_range("2024-01-01", periods=300)
    rng = np.random.default_rng(1)
    C = pd.DataFrame({f"S{k}": 50 * np.cumprod(1 + rng.normal(0, 0.01, len(idx))) for k in range(20)}, index=idx)
    shares = {s: pd.Series(rng.uniform(0.3, 0.7, len(idx)), index=idx) for s in C.columns}
    df = gamma.flow_frame(C, shares)
    assert set(df.q.dropna().unique()) == {0, 1, 2, 3, 4}
    # dev on day D uses shares up to D only: changing a later share leaves D's dev as it was.
    d = idx[150]
    before = df[(df.date == d) & (df.s == "S0")].dev.iloc[0]
    shares["S0"].iloc[200:] = 0.99
    after = gamma.flow_frame(C, shares)
    assert after[(after.date == d) & (after.s == "S0")].dev.iloc[0] == before
    text = "\n".join(gamma.flow_lines(df, "bullish premium share", str(idx[180].date())))
    assert "most bullish minus most bearish" in text and "S0" not in text


def test_the_gamma_task_needs_its_key_before_anything_slow(monkeypatch):
    from research import run

    monkeypatch.setenv("RESEARCH_TASK", "gamma")
    monkeypatch.delenv("UNUSUAL_WHALES_API_KEY", raising=False)
    with pytest.raises(SystemExit) as e:
        run.main()
    assert "UNUSUAL_WHALES_API_KEY" in str(e.value)
