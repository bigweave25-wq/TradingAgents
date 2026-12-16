"""Fetches the desk's ledger from GitHub, so the bridge can run on a server without running the desk there.

The desk runs on GitHub Actions. After each morning scan it uploads an encrypted copy of its ledger as the
artifact `desk-ledger-backup` (.github/workflows/desk.yml, "Encrypt the ledger backup"). This downloads the
newest one, decrypts it with the same passphrase (LEDGER_BACKUP_PASSPHRASE), and writes desk.db where the
bridge reads it. GitHub stays the only place that sends alerts; the server only trades.

Only a morning ledger is used: from a run on the main branch, made today (New York date), holding a finished
`scan` run that started at or after 07:30 ET. A scan the scheduler fired in the night has none of the
morning's tickets and is refused. The artifact used is noted beside desk.db (desk.db.pulled), so a later
check (`run --repull`, until `place_from_ny`) downloads again only when a newer morning ledger appears.

Needs, in the environment or the server's .env:
  GITHUB_REPOSITORY          owner/name, e.g. bigweave25-wq/tradingagents
  GITHUB_TOKEN               a fine-grained token with read-only "Actions" access to that one repository
  LEDGER_BACKUP_PASSPHRASE   the same phrase as the repository secret
"""

from __future__ import annotations

import io
import json
import os
import shutil
import sqlite3
import subprocess
import tarfile
import tempfile
import urllib.error
import urllib.request
import zipfile
from datetime import datetime
from pathlib import Path
from zoneinfo import ZoneInfo

NY = ZoneInfo("America/New_York")
API = "https://api.github.com"
# The earliest New York time a scan counts as the morning scan (the real one runs at about 8:08 ET).
MORNING_FROM = "07:30"


class PullError(RuntimeError):
    pass


def _get(url: str, token: str, accept: str = "application/vnd.github+json") -> bytes:
    req = urllib.request.Request(
        url,
        headers={"Authorization": f"Bearer {token}", "Accept": accept, "X-GitHub-Api-Version": "2022-11-28"},
    )
    try:
        with urllib.request.urlopen(req, timeout=60) as r:
            return r.read()
    except urllib.error.HTTPError as e:
        hint = " (check GITHUB_TOKEN: it needs read access to Actions on this repository)" if e.code in (401, 403, 404) else ""
        raise PullError(f"GitHub answered {e.code} for {url.split('?')[0]}{hint}") from e
    except (urllib.error.URLError, TimeoutError, OSError) as e:
        # No network, a DNS failure or a timeout: a PullError, so `pull --wait-until` tries again.
        raise PullError(f"could not reach GitHub ({e})") from e


def backups(repo: str, token: str) -> list[dict]:
    """The ledger backups uploaded by runs on main, newest first."""
    data = json.loads(_get(f"{API}/repos/{repo}/actions/artifacts?name=desk-ledger-backup&per_page=30", token))
    live = [a for a in data.get("artifacts", []) if not a.get("expired")]
    if not live:
        raise PullError("no desk-ledger-backup artifact on GitHub: is LEDGER_BACKUP_PASSPHRASE set as a repository secret?")
    main = [a for a in live if (a.get("workflow_run") or {}).get("head_branch") == "main"]
    if not main:
        raise PullError("no desk-ledger-backup artifact from the main branch")
    return sorted(main, key=lambda a: a["created_at"], reverse=True)


def made_on(artifact: dict) -> str:
    """The New York date the backup was made."""
    return datetime.fromisoformat(artifact["created_at"].replace("Z", "+00:00")).astimezone(NY).date().isoformat()


def decrypt(blob: bytes, passphrase: str) -> bytes:
    """Same cipher and settings as .github/scripts/ledger-vault.sh."""
    if not shutil.which("openssl"):
        raise PullError("openssl is not installed")
    out = subprocess.run(
        ["openssl", "enc", "-d", "-aes-256-cbc", "-pbkdf2", "-iter", "200000", "-pass", "env:LEDGER_PASS"],
        input=blob,
        capture_output=True,
        env={**os.environ, "LEDGER_PASS": passphrase},
        check=False,
    )
    if out.returncode != 0:
        raise PullError("could not decrypt the ledger: LEDGER_BACKUP_PASSPHRASE does not match the repository secret")
    return out.stdout


def scanned_today(db: Path, today: str, from_ny: str = MORNING_FROM) -> bool:
    """True when the ledger holds a finished scan that started on `today` (New York date) at or after
    `from_ny`. A backup made earlier (a scan fired at 1 AM, say) has none of today's tickets."""
    con = sqlite3.connect(f"file:{db}?mode=ro", uri=True)
    try:
        rows = con.execute("SELECT started_at FROM runs WHERE kind = 'scan' AND finished_at IS NOT NULL").fetchall()
    except sqlite3.DatabaseError:
        return False
    finally:
        con.close()
    return any(_morning(started, today, from_ny) for (started,) in rows)


def _morning(started, today: str, from_ny: str) -> bool:
    try:
        when = datetime.fromisoformat(str(started).replace("Z", "+00:00"))
    except ValueError:
        return False
    if when.tzinfo is None:
        return False
    ny = when.astimezone(NY)
    return ny.date().isoformat() == today and ny.strftime("%H:%M") >= from_ny


def marker(dest_db: Path) -> Path:
    return dest_db.with_name(dest_db.name + ".pulled")


def pulled_artifact(dest_db: Path) -> str | None:
    """The created_at of the artifact desk.db came from, if it was pulled."""
    m = marker(dest_db)
    return m.read_text().strip() if m.exists() and dest_db.exists() else None


def pull(dest_db: Path, env: dict[str, str], today: str) -> str:
    """Writes today's newest morning ledger to dest_db. Returns a one-line description. Raises PullError when
    there is none yet (the morning scan has not run, or failed), so stale tickets are never traded."""
    repo, token, phrase = env.get("GITHUB_REPOSITORY", ""), env.get("GITHUB_TOKEN", ""), env.get("LEDGER_BACKUP_PASSPHRASE", "")
    missing = [k for k, v in (("GITHUB_REPOSITORY", repo), ("GITHUB_TOKEN", token), ("LEDGER_BACKUP_PASSPHRASE", phrase)) if not v]
    if missing:
        raise PullError("missing " + ", ".join(missing))
    art = backups(repo, token)[0]
    day = made_on(art)
    if day != today:
        raise PullError(f"the newest ledger backup is from {day}, not today ({today}): the morning scan has not uploaded yet")
    if pulled_artifact(dest_db) == art["created_at"]:
        return f"unchanged: already have the ledger from {art['created_at']}"
    data = _download(art, token, phrase)
    dest_db.parent.mkdir(parents=True, exist_ok=True)
    # Write beside it, check it, then swap, so the bridge never reads a half-written or stale file.
    with tempfile.NamedTemporaryFile(dir=dest_db.parent, delete=False) as tmp:
        tmp.write(data)
    try:
        if not scanned_today(Path(tmp.name), today):
            raise PullError(
                f"the newest ledger backup ({art['created_at']}) has no morning scan from today (one started at or"
                f" after {MORNING_FROM} ET)"
            )
    except BaseException:
        os.unlink(tmp.name)
        raise
    os.replace(tmp.name, dest_db)
    marker(dest_db).write_text(art["created_at"])
    return f"ledger from {art['created_at']} ({len(data) // 1024} KB) -> {dest_db}"


def _download(art: dict, token: str, phrase: str) -> bytes:
    zipped = _get(art["archive_download_url"], token, accept="application/octet-stream")
    with zipfile.ZipFile(io.BytesIO(zipped)) as z:
        blob = z.read("ledger.tar.gz.enc")
    tar_bytes = decrypt(blob, phrase)
    with tarfile.open(fileobj=io.BytesIO(tar_bytes), mode="r:gz") as tar:
        member = next((m for m in tar.getmembers() if m.name.endswith("desk/data/desk.db") and m.isfile()), None)
        if member is None:
            raise PullError("the backup has no desk/data/desk.db")
        return tar.extractfile(member).read()
