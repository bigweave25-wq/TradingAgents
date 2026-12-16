"""python -m quant <command> (run from desk/). Commands: improve, score, library."""
from __future__ import annotations

import argparse
import sys
import time


def _library(args) -> int:
    from . import library
    from .state import State

    lib = State(args.state).library() if args.state else {}
    champ = (State(args.state).get("champion") or {}) if args.state else {}
    used = set(champ.get("features") or library.research_features())
    for name, f in library.REGISTRY.items():
        status = "champion" if name in used else lib.get(name, {}).get("status", "candidate")
        print(f"{name:18s} {status:9s} {f.group:8s} {f.basis}")
    return 0


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(prog="python -m quant", description=__doc__)
    sub = ap.add_subparsers(dest="cmd", required=True)
    common = argparse.ArgumentParser(add_help=False)
    common.add_argument("--bars", help="offline bars folder (daily/<SYM>.json, universe.json); default $DESK_OFFLINE_BARS")
    common.add_argument("--state", required=True, help="state folder (champion.json, tries.jsonl, report.md, cache/)")
    p = sub.add_parser("improve", parents=[common], help="the weekly self-improvement loop")
    p.add_argument("--max-tries", type=int, default=12, help="challengers to try this run (default 12)")
    p.add_argument("--only", help="comma-separated challenger ids to try instead of the rotation (diagnosis)")
    p = sub.add_parser("score", parents=[common], help="today's picks from the champion (and shadow)")
    p.add_argument("--out", help="write the picks JSON here")
    p.add_argument("--date", help="score this session (YYYY-MM-DD) instead of the latest")
    p.add_argument("--top", type=int, help="number of picks (default: the formula's top k)")
    p = sub.add_parser("library", help="list every feature and its status")
    p.add_argument("--state")
    args = ap.parse_args(argv)
    t0 = time.time()
    if args.cmd == "improve":
        from .improve import main as run
    elif args.cmd == "score":
        from .score import main as run
    else:
        return _library(args)
    rc = run(args)
    try:
        import resource

        peak = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss / (1024 * 1024 if sys.platform == "darwin" else 1024)
        mem = f", peak memory {peak:,.0f} MB"
    except ImportError:  # Windows
        mem = ""
    print(f"[{args.cmd}] {time.time() - t0:.0f}s{mem}", file=sys.stderr)
    return rc


if __name__ == "__main__":
    raise SystemExit(main())
