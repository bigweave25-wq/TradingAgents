"""Fitting a ticket to the bridge's per-ticket caps: the size can only shrink, never grow.

A ticket over `max_shares_per_ticket` or `max_notional_per_ticket` is cut to the most whole shares that fit,
split between its targets in the same proportion (target 1 gets the odd share). It is skipped instead when
not even 1 share fits, or when at the smaller size target 1 no longer pays `minRewardToCost` times the
round-trip cost (the desk's own rule, desk/src/risk/riskDesk.ts, with the desk's costs from desk.json, plus
IBKR's minimum commission per order, which weighs more on a few shares).
"""

from __future__ import annotations

import dataclasses
import json
import math
from dataclasses import dataclass

from .tickets import Target, Ticket


@dataclass(frozen=True)
class Fit:
    ticket: Ticket | None  # the ticket to send (maybe smaller), or None to skip it
    note: str | None = None  # what was changed, or why it is skipped


def fit_to_caps(t: Ticket, settings) -> Fit:
    by_notional = math.floor(settings.limit("max_notional_per_ticket") / t.far) if t.far > 0 else 0
    fits = min(t.quantity, settings.limit("max_shares_per_ticket"), by_notional)
    if fits >= t.quantity:
        return Fit(t)
    if fits < 1:
        return Fit(None, "not even 1 share fits the per-ticket caps")
    smaller = shrink(t, fits)
    why = reward_problem(smaller, settings)
    if why:
        return Fit(None, f"shrunk to {fits} shares to fit the caps, {why}")
    return Fit(smaller, f"shrunk from {t.quantity} to {fits} shares to fit the per-ticket caps")


def shrink(t: Ticket, quantity: int) -> Ticket:
    first = math.ceil(quantity * t.targets[0].quantity / t.quantity)
    sizes = [first] + ([quantity - first] if len(t.targets) > 1 else [])
    targets = tuple(Target(tg.price, q) for tg, q in zip(t.targets, sizes))
    raw = dict(t.raw)
    raw["quantity"] = quantity
    raw["targets"] = [{**src, "quantity": q} for src, q in zip(t.raw.get("targets", []), sizes)]
    if raw.get("riskDollars"):
        raw["riskDollars"] = round(raw["riskDollars"] * quantity / t.quantity, 2)
    return dataclasses.replace(t, quantity=quantity, targets=targets, raw=raw)


def reward_problem(t: Ticket, settings) -> str | None:
    costs, need = desk_costs(settings)
    smallest = min(tg.quantity for tg in t.targets if tg.quantity > 0)
    commission = max(costs["commissionPerShare"], settings["costs"]["min_commission_per_order"] / smallest)
    round_trip = 2 * t.far * costs["slippageBps"] / 10_000 + 2 * commission
    reward = (t.targets[0].price - t.far) if t.long else (t.far - t.targets[0].price)
    if reward < need * round_trip:
        return f"target 1 pays ${reward:.2f} a share, under {need:g}x the ${round_trip:.2f} round-trip cost"
    return None


def desk_costs(settings) -> tuple[dict, float]:
    """The desk's trading costs and its minimum reward-to-cost multiple (desk.json), with the desk's defaults."""
    p = settings.path("desk_config")
    desk = json.loads(p.read_text()) if p and p.exists() else {}
    costs = {"slippageBps": 5, "commissionPerShare": 0, **(desk.get("costs") or {})}
    return costs, float((desk.get("risk") or {}).get("minRewardToCost", 2))
