"""The desk's Kill switch button, seen by the bridge on every pass, even on a server.

A Kill switch tap (or /kill) reaches the desk's ledger at the desk's next run, but a bridge on a server only
downloads the morning ledger (pull.py), so a Kill tapped later in the day never reached it. Now the tap-answer
job (.github/workflows/taps.yml) uploads a tiny artifact named `bridge-kill` (`bridge-kill-2` and `-3` for a
second and third Kill that shift) as soon as it sees a Kill tap from your chat. Before each pass the bridge asks GitHub for today's `bridge-kill` artifacts, with the same
read-only GITHUB_TOKEN that `pull` uses. For one it has not seen before, it turns its own kill switch on (the
STOP file next to settings.json): unfilled entries are cancelled and nothing new is sent; stops and targets
stay at IBKR. /resume to the bridge bot turns it off again. Each tap is applied once: its artifact id is
noted in PHONE_KILL.seen beside STOP, so a /resume is never undone by the same tap. The third Kill handed on
in a shift (`bridge-kill-3`) holds for the rest of the day: the tap job hands on no fourth, so /resume can't
lift it, and every Kill tap stops the bridge.

When GitHub can't be asked FAIL_CLOSED_AFTER passes in a row, the switch counts as on until it can be asked
again: not knowing whether Kill was tapped is never taken as not tapped. A Kill tapped outside the tap job's
hours still reaches the bridge through the desk's own kill switch in the next morning's ledger.
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Callable

from .pull import API, PullError, _get, made_on

# The tap job hands on up to three Kills a shift, one artifact name each (.github/workflows/taps.yml).
ARTIFACTS = ("bridge-kill", "bridge-kill-2", "bridge-kill-3")
LAST = ARTIFACTS[-1]
SEEN_FILE = "PHONE_KILL.seen"
# About three minutes at the bridge's usual one pass a minute.
FAIL_CLOSED_AFTER = 3


class PhoneKill:
    def __init__(
        self,
        repo: str,
        fetch: Callable[[str], bytes],
        root: Path,
        today: Callable[[], str],
        notify: Callable[[str], None] = lambda _t: None,
        fail_closed_after: int = FAIL_CLOSED_AFTER,
    ):
        self.repo = repo
        self.fetch = fetch
        self.root = Path(root)
        self.today = today
        self.notify = notify
        self.fail_closed_after = fail_closed_after
        self.failures = 0

    @property
    def stop_file(self) -> Path:
        return self.root / "STOP"

    @property
    def seen_file(self) -> Path:
        return self.root / SEEN_FILE

    def taps_today(self) -> list[dict]:
        """Today's (New York date) Kill taps: `bridge-kill` artifacts from this repository's main branch."""
        day, found = self.today(), []
        for name in ARTIFACTS:
            data = json.loads(self.fetch(f"{API}/repos/{self.repo}/actions/artifacts?name={name}&per_page=30"))
            found += [a for a in data.get("artifacts", []) if _ours(a) and made_on(a) == day]
        return found

    def seen(self) -> set[str]:
        if not self.seen_file.exists():
            return set()
        return {line.strip() for line in self.seen_file.read_text().splitlines() if line.strip()}

    def check(self) -> bool:
        """True when the phone says stop: a Kill tap not seen before (the STOP file is now on), or GitHub could
        not be asked for the last FAIL_CLOSED_AFTER passes. Never raises: the pass that follows still manages
        stops, targets and the out-by close."""
        try:
            taps = self.taps_today()
        except Exception as e:  # noqa: BLE001  (an answer we can't read is the same as no answer)
            self.failures += 1
            print(f"Could not check for a Kill tap on GitHub ({_why(e)}); {self.failures} in a row.")
            if self.failures == self.fail_closed_after:
                self.notify(f"could not check GitHub for a Kill switch tap {self.failures} times in a row ({_why(e)})."
                            " Counting the kill switch as ON until it can check again.")
            return self.failures >= self.fail_closed_after
        if self.failures >= self.fail_closed_after:
            self.notify("can check GitHub for a Kill switch tap again.")
        self.failures = 0
        if any(a.get("name") == LAST for a in taps):
            # The tap job hands on no Kill after this one, so /resume can't lift it until tomorrow.
            self.stop_file.touch()
            return True
        seen = self.seen()
        new = [a for a in taps if str(a.get("id")) not in seen]
        if not new:
            return False
        self.stop_file.touch()
        with self.seen_file.open("a") as f:
            f.writelines(f"{a.get('id')}\n" for a in new)
        print(f"Kill switch tapped on your phone ({new[0].get('created_at')}): the kill switch is ON."
              " /resume to the bridge bot turns it off.")
        return True


def _ours(artifact: dict) -> bool:
    """An artifact from a run on this repository's main branch, not a fork's branch that happens to be named main."""
    run = artifact.get("workflow_run") or {}
    if artifact.get("expired") or run.get("head_branch") != "main":
        return False
    repo, head = run.get("repository_id"), run.get("head_repository_id")
    return repo is None or head is None or repo == head


def _why(e: Exception) -> str:
    return str(e) if isinstance(e, PullError) else f"{type(e).__name__}: {e}"


def from_env(env: dict[str, str], root: Path, today: Callable[[], str],
             notify: Callable[[str], None] = lambda _t: None) -> PhoneKill | None:
    """The check, when the server has GITHUB_REPOSITORY and GITHUB_TOKEN (as `pull` needs); else None."""
    repo, token = env.get("GITHUB_REPOSITORY", "").strip(), env.get("GITHUB_TOKEN", "").strip()
    if not repo or not token:
        return None
    return PhoneKill(repo, lambda url: _get(url, token), root, today, notify)
