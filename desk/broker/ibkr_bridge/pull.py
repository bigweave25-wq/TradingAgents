"""Fetches the desk's ledger from GitHub, so the bridge can run on a server without running the desk there.

The desk runs on GitHub Actions. After each morning scan it uploads an encrypted copy of its ledger as the
artifact `desk-ledger-backup` (.github/workflows/desk.yml, "Encrypt the ledger backup"). This downloads the
newest one, decrypts it with the same passphrase (LEDGER_BACKUP_PASSPHRASE), and writes desk.db where the
bridge reads it. GitHub stays the only place that sends alerts; the server only trades.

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
import urllib.request
import zipfile
from datetime import datetime
from pathlib import Path
from zoneinfo import ZoneInfo

NY = ZoneInfo("America/New_York")
API = "https://api.github.com"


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


def newest_backup(repo: str, token: str) -> dict:
    data = json.loads(_get(f"{API}/repos/{repo}/actions/artifacts?name=desk-ledger-backup&per_page=10", token))
    live = [a for a in data.get("artifacts", []) if not a.get("expired")]
    if not live:
        raise PullError("no desk-ledger-backup artifact on GitHub: is LEDGER_BACKUP_PASSPHRASE set as a repository secret?")
    return max(live, key=lambda a: a["created_at"])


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


def scanned_today(db: Path, today: str) -> bool:
    """True when the ledger holds a finished morning scan that started on `today` (New York date). A backup
    made earlier the same day (a manual run at 1 AM, say) has none of today's tickets."""
    con = sqlite3.connect(f"file:{db}?mode=ro", uri=True)
    try:
        rows = con.execute("SELECT started_at FROM runs WHERE kind = 'scan' AND finished_at IS NOT NULL").fetchall()
    except sqlite3.DatabaseError:
        return False
    finally:
        con.close()
    for (started,) in rows:
        try:
            when = datetime.fromisoformat(str(started).replace("Z", "+00:00"))
        except ValueError:
            continue
        if when.tzinfo and when.astimezone(NY).date().isoformat() == today:
            return True
    return False


def pull(dest_db: Path, env: dict[str, str], today: str) -> str:
    """Writes the newest ledger to dest_db. Returns a one-line description. Raises PullError when the newest
    backup is not from `today` (the morning scan has not run yet, or failed), so stale tickets are never traded."""
    repo, token, phrase = env.get("GITHUB_REPOSITORY", ""), env.get("GITHUB_TOKEN", ""), env.get("LEDGER_BACKUP_PASSPHRASE", "")
    missing = [k for k, v in (("GITHUB_REPOSITORY", repo), ("GITHUB_TOKEN", token), ("LEDGER_BACKUP_PASSPHRASE", phrase)) if not v]
    if missing:
        raise PullError("missing " + ", ".join(missing))
    art = newest_backup(repo, token)
    day = made_on(art)
    if day != today:
        raise PullError(f"the newest ledger backup is from {day}, not today ({today}): the morning scan has not uploaded yet")
    zipped = _get(art["archive_download_url"], token, accept="application/octet-stream")
    with zipfile.ZipFile(io.BytesIO(zipped)) as z:
        blob = z.read("ledger.tar.gz.enc")
    tar_bytes = decrypt(blob, phrase)
    with tarfile.open(fileobj=io.BytesIO(tar_bytes), mode="r:gz") as tar:
        member = next((m for m in tar.getmembers() if m.name.endswith("desk/data/desk.db") and m.isfile()), None)
        if member is None:
            raise PullError("the backup has no desk/data/desk.db")
        data = tar.extractfile(member).read()
    dest_db.parent.mkdir(parents=True, exist_ok=True)
    # Write beside it, check it, then swap, so the bridge never reads a half-written or stale file.
    with tempfile.NamedTemporaryFile(dir=dest_db.parent, delete=False) as tmp:
        tmp.write(data)
    try:
        if not scanned_today(Path(tmp.name), today):
            raise PullError(
                f"the newest ledger backup ({art['created_at']}) was made before today's morning scan finished"
            )
    except BaseException:
        os.unlink(tmp.name)
        raise
    os.replace(tmp.name, dest_db)
    return f"ledger from {art['created_at']} ({len(data) // 1024} KB) -> {dest_db}"
