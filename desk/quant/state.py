"""Files in the state folder.

champion.json   the formula in use: recipe, weights, standardization, its honest numbers, its status
previous.json   the champion before the last change (for rollback)
shadow.json     a challenger that passed every gate, watched beside the champion before it can take over
benched.json    the last champion the drift check benched
cadence.json    when the champion last changed (promotion, refit or rollback): upgrades wait 28 days (cadence.py)
blacklist.json  every benched recipe, kept out of the challengers for a year of new bars
tries.jsonl     every challenger ever tried (written as each is judged) and each new shadow, one JSON line
                each, append-only and hash-chained
library.json    each feature's status (candidate / retired) and try count
report.md       the latest run, in plain English
scores/         the output of each `score` run
cache/          parsed bars, features and outcomes (safe to delete; rebuilt when missing)
"""
from __future__ import annotations

import hashlib
import json
import os

import numpy as np


class LedgerError(RuntimeError):
    pass


def _clean(o):
    if isinstance(o, dict):
        return {str(k): _clean(v) for k, v in o.items()}
    if isinstance(o, (list, tuple)):
        return [_clean(v) for v in o]
    if isinstance(o, np.ndarray):
        return [_clean(v) for v in o.tolist()]
    if isinstance(o, (np.floating, float)):
        x = float(o)
        return x if np.isfinite(x) else None
    if isinstance(o, (np.integer,)):
        return int(o)
    if isinstance(o, np.bool_):
        return bool(o)
    return o


def read_json(path):
    if not os.path.exists(path):
        return None
    with open(path) as f:
        return json.load(f)


def write_json(path, obj):
    tmp = path + ".tmp"
    with open(tmp, "w") as f:
        json.dump(_clean(obj), f, indent=1)
    os.replace(tmp, path)


class Ledger:
    """tries.jsonl: append-only. Each line carries the hash of the line before it, so an edited or
    deleted past line is caught the next time the ledger is read (and the run stops)."""

    def __init__(self, path):
        self.path = path

    def read(self) -> list[dict]:
        if not os.path.exists(self.path):
            return []
        rows, prev = [], "0" * 16
        with open(self.path) as f:
            for i, line in enumerate(f):
                line = line.rstrip("\n")
                if not line:
                    continue
                r = json.loads(line)
                if r.get("prev") != prev:
                    raise LedgerError(f"tries.jsonl line {i + 1} does not follow the line before it: the ledger "
                                      "was edited. It is append-only; restore it from git or a backup.")
                prev = hashlib.sha256(line.encode()).hexdigest()[:16]
                rows.append(r)
        return rows

    def count(self) -> int:
        return len(self.read())

    def append(self, entry: dict) -> dict:
        rows = self.read()
        prev = "0" * 16
        if rows:
            with open(self.path, "rb") as f:
                last = f.read().decode().rstrip("\n").split("\n")[-1]
            prev = hashlib.sha256(last.encode()).hexdigest()[:16]
        entry = dict(_clean(entry), n=len(rows) + 1, prev=prev)
        line = json.dumps(entry, separators=(",", ":"))
        with open(self.path, "a") as f:
            f.write(line + "\n")
        return entry


class State:
    def __init__(self, d):
        self.dir = d
        os.makedirs(d, exist_ok=True)
        self.ledger = Ledger(os.path.join(d, "tries.jsonl"))

    def p(self, name):
        return os.path.join(self.dir, name)

    @property
    def cache(self):
        return self.p("cache")

    def get(self, name):
        return read_json(self.p(name + ".json"))

    def put(self, name, obj):
        write_json(self.p(name + ".json"), obj)

    def remove(self, name):
        if os.path.exists(self.p(name + ".json")):
            os.remove(self.p(name + ".json"))

    def library(self) -> dict:
        return self.get("library") or {}
