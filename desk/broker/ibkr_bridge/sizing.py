"""Fitting a ticket to the bridge's per-ticket caps: the size can only shrink, never grow.

A ticket is cut to the most whole shares that fit every cap, split between its targets in the same proportion
(target 1 gets the odd share):
- `max_shares_per_ticket` shares and `max_notional_per_ticket` dollars;
- at send time, from IBKR: `max_pct_of_netliq_per_ticket` percent of the account's NetLiquidation (the owner's
  rule, 10% a trade) and `max_pct_of_available_funds_per_ticket` percent of IBKR's AvailableFunds, less the
  entries still working today (room for commissions, so IBKR does not refuse the order);
- at half size when the account is far under its high (guards.half_size): half of what the caps allow, after
  the caps (so half size still halves the order when a cap binds, as it nearly always does on a small account).
It is skipped instead when not even 1 share fits, or when at the smaller size target 1 no longer pays
`minRewardToCost` times the round-trip cost (the desk's own rule, desk/src/risk/riskDesk.ts, with the desk's
costs from desk.json, plus IBKR's minimum commission per order, which weighs more on a few shares).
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


@dataclass(frozen=True)
class Room:
    """What IBKR says the account can take now (None where it said nothing)."""

    net_liquidation: float | None = None
    available_funds: float | None = None
    # Entry dollars of today's entries still working at IBKR: not filled, so not yet out of AvailableFunds.
    working: float = 0.0


def notional_caps(settings, room: Room | None) -> list[tuple[float, str]]:
    """Every dollar cap on one ticket, with what it is, smallest first."""
    caps = [(float(settings.limit("max_notional_per_ticket")), "the per-ticket caps")]
    if room is not None:
        pct = settings.limit("max_pct_of_netliq_per_ticket")
        if pct and room.net_liquidation:
            caps.append((room.net_liquidation * pct / 100,
                         f"{pct:g}% of the account's ${room.net_liquidation:,.0f} NetLiquidation"))
        pct = settings.limit("max_pct_of_available_funds_per_ticket")
        if pct and room.available_funds is not None:
            caps.append((max(0.0, room.available_funds * pct / 100 - room.working),
                         f"{pct:g}% of IBKR's ${room.available_funds:,.0f} AvailableFunds"
                         + (f" less ${room.working:,.0f} of entries still working" if room.working else "")))
    return sorted(caps, key=lambda c: c[0])


def fit_to_caps(t: Ticket, settings, room: Room | None = None, half: str | None = None) -> Fit:
    """`room`: the account as IBKR reports it at send time (None where there is no connection, as in the
    `tickets` command). `half`: why the ticket goes at half size, or None."""
    if room is not None and settings.limit("max_pct_of_available_funds_per_ticket") and room.available_funds is None:
        return Fit(None, "IBKR has not reported the account's AvailableFunds: nothing is sent without it")
    cap, cap_name = notional_caps(settings, room)[0]
    by_notional = math.floor(cap / t.far) if t.far > 0 else 0
    by_shares = settings.limit("max_shares_per_ticket")
    capped = min(t.quantity, by_shares, by_notional)
    if capped < 1:
        why = "the per-ticket caps" if by_shares < 1 else cap_name
        return Fit(None, (f"{half}; " if half else "") + f"not even 1 share fits {why}")
    # Half size halves what the caps allow, not the desk's raw size: the desk sizes for its own account, so on a
    # small account a cap nearly always binds, and halving before the caps would change nothing.
    fits = capped // 2 if half else capped
    if fits < 1:
        return Fit(None, f"{half}, and half of {capped} share(s) is under 1 share")
    if fits >= t.quantity:
        return Fit(t)
    smaller = shrink(t, fits)
    why = reward_problem(smaller, settings)
    if why:
        return Fit(None, f"shrunk to {fits} shares to fit the caps, {why}")
    if capped == t.quantity:
        note = f"shrunk from {t.quantity} to {fits} shares: {half}"
    else:
        binding = "the per-ticket caps" if capped == by_shares else cap_name
        note = f"shrunk from {t.quantity} to {capped} shares to fit {binding}" + (
            f", then to {fits}: {half}" if half else "")
    return Fit(smaller, note)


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


def commission_per_share(t: Ticket, settings, costs: dict) -> float:
    """Target 1's own bracket: IBKR's minimum per order spread over target 1's shares, but never more than
    1% of that order's value (IBKR's fixed-pricing cap), and never under the desk's per-share commission."""
    q1 = t.targets[0].quantity
    if q1 <= 0:
        return float(costs["commissionPerShare"])
    order = max(settings["costs"]["min_commission_per_order"], costs["commissionPerShare"] * q1)
    order = min(order, 0.01 * q1 * t.far)
    return max(float(costs["commissionPerShare"]), order / q1)


def reward_problem(t: Ticket, settings) -> str | None:
    costs, need = desk_costs(settings)
    commission = commission_per_share(t, settings, costs)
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
