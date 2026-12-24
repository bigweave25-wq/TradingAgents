"""The desk's Kill switch button reaches the bridge on every pass (phone_kill.py). No network, no TWS: GitHub's
artifact list is a fake, and a fake broker stands in for IBKR. Synthetic tickets only."""

from __future__ import annotations

import json
import sys
from pathlib import Path

import pytest

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent))

from fakes import FakeBroker  # noqa: E402
from ibkr_bridge.__main__ import _kill  # noqa: E402
from ibkr_bridge.cycle import Alerts  # noqa: E402
from ibkr_bridge.phone_kill import ARTIFACTS, FAIL_CLOSED_AFTER, SEEN_FILE, PhoneKill, from_env  # noqa: E402
from ibkr_bridge.pull import PullError  # noqa: E402
from ibkr_bridge.runner import Day  # noqa: E402
from ibkr_bridge.state import State  # noqa: E402
from test_bridge import SESSION, Steps, at, settings, tickets  # noqa: E402,F401  (pytest fixtures)

REPO = "owner/tradingagents"
REPO_ID = 7


def artifact(id_: int, created: str = "2026-12-16T15:02:00Z", branch: str = "main", head_repo: int = REPO_ID,
             expired: bool = False, name: str = ARTIFACTS[0]) -> dict:
    return {"id": id_, "name": name, "created_at": created, "expired": expired,
            "workflow_run": {"head_branch": branch, "repository_id": REPO_ID, "head_repository_id": head_repo}}


class FakeGitHub:
    """GitHub's artifact list. `down` makes every request fail, as a network outage does."""

    def __init__(self):
        self.artifacts: list[dict] = []
        self.down = False
        self.urls: list[str] = []

    def __call__(self, url: str) -> bytes:
        self.urls.append(url)
        if self.down:
            raise PullError("could not reach GitHub (timed out)")
        name = url.split("name=")[1].split("&")[0]
        return json.dumps({"artifacts": [a for a in self.artifacts if a["name"] == name]}).encode()


def phone(root: Path, gh: FakeGitHub, sent: list | None = None) -> PhoneKill:
    return PhoneKill(REPO, gh, root, lambda: SESSION, notify=(sent.append if sent is not None else lambda _t: None))


def test_a_kill_tap_turns_the_bridges_kill_switch_on_and_is_applied_once(tmp_path):
    gh = FakeGitHub()
    p = phone(tmp_path, gh)
    assert p.check() is False
    assert not (tmp_path / "STOP").exists()
    gh.artifacts = [artifact(11)]
    assert p.check() is True
    assert (tmp_path / "STOP").exists()
    assert (tmp_path / SEEN_FILE).read_text().split() == ["11"]
    assert p.check() is False, "the same tap is not news; STOP keeps the switch on"
    assert gh.urls[:3] == [f"https://api.github.com/repos/{REPO}/actions/artifacts?name={n}&per_page=30"
                           for n in ("bridge-kill", "bridge-kill-2", "bridge-kill-3")]


def test_a_second_and_third_kill_in_one_shift_stop_it_again_after_each_resume(settings):
    gh = FakeGitHub()
    p = phone(settings.root, gh)
    gh.artifacts = [artifact(11)]
    assert _kill(settings, p) is True
    (settings.root / "STOP").unlink()
    assert _kill(settings, p) is False
    gh.artifacts.append(artifact(12, "2026-12-16T16:00:00Z", name="bridge-kill-2"))
    assert _kill(settings, p) is True
    (settings.root / "STOP").unlink()
    assert _kill(settings, p) is False
    gh.artifacts.append(artifact(13, "2026-12-16T17:00:00Z", name="bridge-kill-3"))
    assert _kill(settings, p) is True
    # No fourth Kill is handed on, so the third holds for the day: /resume can't lift it.
    (settings.root / "STOP").unlink()
    assert _kill(settings, p) is True
    assert (settings.root / "STOP").exists()


def test_a_third_kill_from_yesterday_does_not_hold_today(tmp_path):
    gh = FakeGitHub()
    gh.artifacts = [artifact(13, "2026-12-15T17:00:00Z", name="bridge-kill-3")]
    assert phone(tmp_path, gh).check() is False


def test_resume_on_the_bridge_bot_is_not_undone_by_the_same_tap_but_a_new_tap_stops_it_again(settings):
    gh = FakeGitHub()
    p = phone(settings.root, gh)
    gh.artifacts = [artifact(11)]
    assert _kill(settings, p) is True
    (settings.root / "STOP").unlink()  # what /resume does (runner.py)
    assert _kill(settings, p) is False
    gh.artifacts = [artifact(12, "2026-12-16T18:30:00Z"), artifact(11)]
    assert _kill(settings, p) is True
    assert (settings.root / "STOP").exists()


def test_a_restarted_bridge_remembers_which_taps_it_applied(tmp_path):
    gh = FakeGitHub()
    gh.artifacts = [artifact(11)]
    assert phone(tmp_path, gh).check() is True
    (tmp_path / "STOP").unlink()
    assert phone(tmp_path, gh).check() is False, "a new process reads PHONE_KILL.seen"


@pytest.mark.parametrize("other", [
    artifact(21, created="2026-12-15T20:00:00Z"),  # yesterday, New York time
    artifact(22, created="2026-12-16T04:30:00Z"),  # 11:30 PM on the 15th in New York
    artifact(23, branch="feature"),  # a pull request's run
    artifact(24, head_repo=999),  # a fork's branch named main
    artifact(25, expired=True),
])
def test_only_todays_taps_from_this_repositorys_main_branch_count(tmp_path, other):
    gh = FakeGitHub()
    gh.artifacts = [other]
    assert phone(tmp_path, gh).check() is False
    assert not (tmp_path / "STOP").exists()


def test_github_unreachable_fails_closed_after_a_few_passes_and_says_so_once(tmp_path):
    gh, sent = FakeGitHub(), []
    p = phone(tmp_path, gh, sent)
    gh.down = True
    for _ in range(FAIL_CLOSED_AFTER - 1):
        assert p.check() is False, "one blip does not cancel the day's entries"
    assert p.check() is True
    assert p.check() is True
    assert len(sent) == 1 and "Counting the kill switch as ON" in sent[0]
    gh.down = False
    assert p.check() is False
    assert len(sent) == 2 and "again" in sent[1]
    assert not (tmp_path / "STOP").exists(), "an outage never leaves STOP behind"


def test_a_garbled_answer_counts_as_a_failed_check(tmp_path):
    p = PhoneKill(REPO, lambda _url: b"<html>", tmp_path, lambda: SESSION, fail_closed_after=1)
    assert p.check() is True


def test_it_is_on_only_where_the_server_can_ask_github(tmp_path):
    assert from_env({}, tmp_path, lambda: SESSION) is None
    assert from_env({"GITHUB_REPOSITORY": REPO}, tmp_path, lambda: SESSION) is None
    assert from_env({"GITHUB_TOKEN": "t"}, tmp_path, lambda: SESSION) is None
    p = from_env({"GITHUB_REPOSITORY": REPO, "GITHUB_TOKEN": "t"}, tmp_path, lambda: SESSION)
    assert isinstance(p, PhoneKill) and p.repo == REPO


def test_without_the_check_the_kill_switch_is_read_as_before(settings):
    assert _kill(settings) is False
    (settings.root / "STOP").touch()
    assert _kill(settings) is True


# --- the day loop halts on the very next pass ---------------------------------------------------------


def test_the_bridge_halts_on_the_next_pass_after_a_kill_tap(settings, tickets):
    b = FakeBroker()
    b.opens.update({"AAPL": 100.0, "TSLA": 100.4})
    state = State(settings.path("state_db"))
    gh, sent = FakeGitHub(), []
    p = phone(settings.root, gh)
    clock = Steps([at(9, 0), at(9, 1), at(9, 2)])
    day = Day(b, state, settings, "DU1", SESSION, list(tickets), True, sent.append, Alerts(sent.append, "[P]"),
              kill=lambda: _kill(settings, p), load_tickets=lambda: list(tickets), clock=clock)
    day.one_pass()
    placed = len(b.placed)
    assert placed > 0 and b.cancelled == []
    gh.artifacts = [artifact(31)]  # Kill tapped; the tap job uploads bridge-kill
    clock.step()
    day.one_pass()
    assert len(b.cancelled) == 2, "both unfilled entries cancelled on the very next pass"
    assert sum("kill switch ON" in m for m in sent) == 1
    clock.step()
    day.one_pass()
    state.close()
    assert len(b.placed) == placed, "nothing new is sent while it is on"
    assert len(b.cancelled) == 2


def test_a_kill_tapped_before_the_window_means_nothing_is_ever_sent(settings, tickets):
    b = FakeBroker()
    b.opens.update({"AAPL": 100.0, "TSLA": 100.4})
    state = State(settings.path("state_db"))
    gh = FakeGitHub()
    gh.artifacts = [artifact(41, created="2026-12-16T13:00:00Z")]  # 8 AM ET, after the morning download
    p = phone(settings.root, gh)
    day = Day(b, state, settings, "DU1", SESSION, list(tickets), True, print, Alerts(print, "[P]"),
              kill=lambda: _kill(settings, p), load_tickets=lambda: list(tickets), clock=lambda: at(9, 0))
    day.one_pass()
    state.close()
    assert b.placed == []
