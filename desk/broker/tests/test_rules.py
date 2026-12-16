"""The bridge's own ground rules, tested so a later change cannot drop them quietly.

- Paper mode trades only a paper account (DU...).
- Live mode needs every switch: mode live, live.enabled, the exact live account, and the confirm phrase.
- Only ib.py talks to IBKR: no other file imports ib_async or places or cancels an order, and no file of
  the bridge imports an AI model's library (no AI ever gets a broker call).
"""

from __future__ import annotations

import ast
import json
import sys
from pathlib import Path

import pytest

HERE = Path(__file__).resolve().parent
PACKAGE = HERE.parent / "ibkr_bridge"
sys.path.insert(0, str(HERE.parent))

from ibkr_bridge.safety import Refusal, choose_account  # noqa: E402
from ibkr_bridge.settings import LIVE_PHRASE, load_settings  # noqa: E402

ORDER_CALLS = {"placeOrder", "cancelOrder", "reqGlobalCancel", "bracketOrder"}
AI_LIBRARIES = {"anthropic", "openai", "langchain", "langgraph", "google.generativeai", "litellm"}


def settings_from(tmp_path, data: dict):
    p = tmp_path / "settings.json"
    p.write_text(json.dumps(data))
    return load_settings(p)


@pytest.mark.parametrize("account", ["U1234567", "F1234567", "I1234567", "1234567", "XDU123", "du1234567"])
def test_paper_mode_refuses_every_account_that_is_not_a_paper_account(tmp_path, account):
    s = settings_from(tmp_path, {})
    with pytest.raises(Refusal):
        choose_account(s, [account])


def test_paper_mode_accepts_a_du_account(tmp_path):
    assert choose_account(settings_from(tmp_path, {}), ["DU1234567"]) == "DU1234567"


LIVE = {"mode": "live", "live": {"enabled": True, "account": "U7654321"}}


@pytest.mark.parametrize(
    "missing",
    ["enabled", "account", "phrase", "mode"],
)
def test_live_needs_every_switch(tmp_path, monkeypatch, missing):
    data = json.loads(json.dumps(LIVE))
    monkeypatch.setenv("IBKR_LIVE_CONFIRM", LIVE_PHRASE)
    if missing == "enabled":
        data["live"]["enabled"] = False
    elif missing == "account":
        data["live"]["account"] = "U0000000"
    elif missing == "phrase":
        monkeypatch.setenv("IBKR_LIVE_CONFIRM", "yes")
    elif missing == "mode":
        data["mode"] = "paper"  # live switches on, but paper mode: a live account is refused
    with pytest.raises(Refusal):
        choose_account(settings_from(tmp_path, data), ["U7654321"])


def test_live_with_every_switch_on_is_allowed(tmp_path, monkeypatch):
    monkeypatch.setenv("IBKR_LIVE_CONFIRM", LIVE_PHRASE)
    assert choose_account(settings_from(tmp_path, LIVE), ["U7654321"]) == "U7654321"


def modules():
    return sorted(p for p in PACKAGE.glob("*.py"))


def imported_names(tree: ast.AST) -> set[str]:
    out = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            out |= {a.name for a in node.names}
        elif isinstance(node, ast.ImportFrom) and node.module:
            out.add(node.module)
    return out


def called_attributes(tree: ast.AST) -> set[str]:
    return {n.func.attr for n in ast.walk(tree) if isinstance(n, ast.Call) and isinstance(n.func, ast.Attribute)}


def test_only_ib_py_imports_ib_async_or_places_orders():
    assert (PACKAGE / "ib.py").exists() and len(modules()) > 5
    for path in modules():
        tree = ast.parse(path.read_text(), filename=str(path))
        names = imported_names(tree)
        if path.name != "ib.py":
            assert not any(n == "ib_async" or n.startswith("ib_async.") for n in names), f"{path.name} imports ib_async"
            assert not (called_attributes(tree) & ORDER_CALLS), f"{path.name} calls IBKR's order API"


def test_no_ai_library_anywhere_in_the_bridge():
    for path in modules():
        names = imported_names(ast.parse(path.read_text(), filename=str(path)))
        hits = {n for n in names if any(n == lib or n.startswith(lib + ".") for lib in AI_LIBRARIES)}
        assert not hits, f"{path.name} imports {hits}"
