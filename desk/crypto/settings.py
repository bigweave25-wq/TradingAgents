"""Reads config.json. Every setting lives there; the code holds none."""

import json
from pathlib import Path

HERE = Path(__file__).resolve().parent


def load(path: Path | None = None) -> dict:
    return json.loads((path or HERE / "config.json").read_text())


def slippage(config: dict, symbol: str) -> float:
    """Assumed slippage a side, as a fraction (0.0005 = 0.05%)."""
    table = config["costs"]["slippagePct"]
    return table.get(symbol, table["default"]) / 100


def fee(config: dict) -> float:
    return config["costs"]["feePct"] / 100
