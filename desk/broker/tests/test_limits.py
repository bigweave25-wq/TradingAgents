"""The bridge's limits, held at the numbers in force, in the defaults and in settings.example.json.

The other tests check that the bridge obeys a limit; this one checks that the limit itself hasn't moved. Only
the owner changes one: when he does, change the number here in the same pull request. The desk's own limits
are held the same way in desk/test/limits.test.ts.
"""

from __future__ import annotations

import json
import sys
from pathlib import Path

import pytest

BROKER = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(BROKER))

from ibkr_bridge.settings import DEFAULTS, LIVE_CEILINGS  # noqa: E402

LIMITS = {
    ("mode",): "paper",
    ("limits", "max_pct_of_netliq_per_ticket"): 10,
    ("limits", "half_size_below_pct_of_high"): 80,
    ("limits", "min_net_liquidation_pct_of_high"): 75,
    ("limits", "max_new_tickets_per_day"): 3,
    ("limits", "max_notional_per_ticket"): 10000,
    ("limits", "max_notional_per_day"): 25000,
    ("limits", "min_price"): 5,
    ("limits", "allow_short"): False,
    ("live", "enabled"): False,
    ("live", "min_paper_sessions"): 10,
    ("live", "max_new_tickets_per_day"): 1,
    ("live", "max_notional_per_ticket"): 2000,
}
# Not in settings.example.json, which leaves them at the default.
DEFAULT_ONLY = {
    ("limits", "max_day_loss_pct"): 2.0,
    ("limits", "max_big_losses_per_day"): 2,
    ("live", "min_filled_trades"): 10,
}


def at(data: dict, path: tuple[str, ...]):
    for key in path:
        data = data[key]
    return data


@pytest.mark.parametrize("path", [*LIMITS, *DEFAULT_ONLY], ids=".".join)
def test_the_defaults_keep_the_limit(path):
    assert at(DEFAULTS, path) == {**LIMITS, **DEFAULT_ONLY}[path], "only the owner changes this limit"


@pytest.mark.parametrize("path", LIMITS, ids=".".join)
def test_the_example_settings_keep_the_limit(path):
    example = json.loads((BROKER / "settings.example.json").read_text())
    assert at(example, path) == LIMITS[path], "only the owner changes this limit"


def test_live_never_sends_more_than_three_tickets_a_day():
    assert LIVE_CEILINGS["max_new_tickets_per_day"] == 3
