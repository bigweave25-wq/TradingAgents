"""One bridge per computer: two would each send the day's tickets."""

from __future__ import annotations

from pathlib import Path


class AlreadyRunning(RuntimeError):
    pass


def single_bridge(path: Path):
    """Takes the lock file next to broker.db and keeps it until the process ends. Raises AlreadyRunning when
    another bridge holds it. Returns the open file: keep a reference to it."""
    path.parent.mkdir(parents=True, exist_ok=True)
    fh = open(path, "a+")  # noqa: SIM115  (held open for the life of the process)
    try:
        _lock(fh)
    except OSError as e:
        fh.close()
        raise AlreadyRunning(f"another bridge is already running here (lock file {path})") from e
    return fh


def _lock(fh) -> None:
    try:
        import fcntl
    except ImportError:  # Windows
        import msvcrt

        msvcrt.locking(fh.fileno(), msvcrt.LK_NBLCK, 1)
        return
    fcntl.flock(fh.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
