"""The bridge's settings: desk/broker/settings.json, over these defaults. Paths are relative to that file."""

from __future__ import annotations

import copy
import json
from dataclasses import dataclass
from pathlib import Path

DEFAULTS: dict = {
    # "paper" (default) or "live". Live needs every switch in "live" below; see README.md.
    "mode": "paper",
    "host": "127.0.0.1",
    # TWS paper 7497, TWS live 7496, IB Gateway paper 4002, IB Gateway live 4001.
    "port": 7497,
    # The bridge's own client id. `check` uses client_id+1, `flatten` (dry run) +2 and the watchdog +3, so they
    # can connect while the bridge runs. Only the bridge's own id can cancel the bridge's orders (an IBKR rule).
    "client_id": 17,
    # Blank: the only account the login manages. Set it if you have more than one.
    "account": "",
    # IBKR paper account numbers start with DU.
    "paper_account_prefixes": ["DU"],
    "desk_db": "../data/desk.db",
    "desk_config": "../config/desk.json",
    # Read tickets from this JSON file instead of the desk's ledger (a list of tickets). Paper only: live mode
    # refuses it, and trades only tickets whose alert is in the desk's ledger.
    "tickets_json": None,
    "state_db": "../data/broker.db",
    # Which of the desk's buckets the bridge trades. "core" are the morning plans that the money gate scores.
    "buckets": ["core"],
    "limits": {
        "max_new_tickets_per_day": 3,
        "max_shares_per_ticket": 500,
        "max_notional_per_ticket": 10000,
        # Each ticket is also capped, at send time, at this percent of the account's NetLiquidation (the owner's
        # rule: at most 10% of the account a trade) and at this percent of IBKR's AvailableFunds less the
        # entries still working today (room for commissions), both as IBKR reports them then. A ticket over a cap
        # is shrunk to the shares that fit, or skipped under 1 share.
        "max_pct_of_netliq_per_ticket": 10,
        "max_pct_of_available_funds_per_ticket": 90,
        "max_notional_per_day": 25000,
        "min_price": 5,
        # Shorts stay off until the margin-account checks (borrow, SSR, day-trade rule) are built. Keep false.
        "allow_short": False,
        # Close-only (nothing new; unfilled entries cancelled) when the account's NetLiquidation is down this
        # many percent since the day's first reading, or is under its floor. The floor is the larger of
        # min_net_liquidation dollars and min_net_liquidation_pct_of_high percent of the highest value the bridge
        # has seen for this account (deposits raise that high; after a withdrawal run `reset-high`).
        # 75 means close-only after a 25% drop from the high (the owner's rule: pause at a 20-25% drawdown).
        # Floors and the half-size line are "larger is stricter": the larger of "limits" and the mode's own block
        # ("paper" or "live" below) wins, so a mode block can raise them, never lower them.
        "max_day_loss_pct": 2.0,
        "min_net_liquidation": 0,
        "min_net_liquidation_pct_of_high": 75,
        # Half size: when NetLiquidation is under this percent of the high, each new ticket goes at half of what
        # the caps above allow (halved after the caps, so it still bites when a cap binds). 80 means half size
        # after a 20% drop from the high (the owner's rule).
        "half_size_below_pct_of_high": 80,
        # Order legs a ticket sends: 6 (two brackets of three). A runaway guard, well above the day's caps.
        "max_orders_per_hour": 30,
        # Pause for the day after this many trades that each lost more than big_loss_r R.
        "max_big_losses_per_day": 2,
        "big_loss_r": 1.5,
        # Skip a stock that is halted now, or this many percent or more away from yesterday's close (both only
        # when IBKR's market data gives the numbers).
        "max_move_from_close_pct": 15,
    },
    # Paper only, on top of "limits": a fixed $2,000 floor for the $50,000 paper account.
    "paper": {"min_net_liquidation": 2000},
    # IBKR's minimum commission per order (fixed pricing: $1). Only used to check that a ticket shrunk to fit
    # the caps still pays for its costs; the desk's own costs come from desk.json.
    "costs": {"min_commission_per_order": 1.0},
    # The out-by close: a limit order this many percent through the last price on the first try, then the
    # next, then a market order. Each try waits one pass (a minute) and is cancelled before the next.
    "out_by_close": {"limit_through_pct": [1.0, 3.0]},
    "times": {
        # New York time: the earliest the bridge sends the day's entry orders.
        "place_from_ny": "08:00",
        # The desk's time zone: entries still unfilled at this time are cancelled (blueprint: no new day
        # trades after 1:30 PM MT).
        "no_new_entries_after": "13:30",
        # Minutes after 9:30 ET: an unfilled entry is cancelled if IBKR still cannot give today's opening price
        # (no market data), because then the bridge cannot tell whether the stock gapped past the range. While
        # the open is unknown, an entry is cancelled at once if the last price is already past the far end.
        # 2 minutes. Paper may wait longer for delayed data (a paper account without subscriptions); live never
        # waits more than 2 (OPEN_UNKNOWN_LIVE_MAX). The day's report counts these cancels.
        "open_unknown_cancel_minutes": 2,
        # Minutes after the last out-by time before Telegram warns that something is still open.
        "still_open_warning_minutes": 5,
    },
    # The out-by watchdog (`python -m ibkr_bridge watchdog --send`, run by its own timer at 12:50 and 15:50 ET; it
    # acts 10 minutes before the close, see calendar.py). With "flatten" true it also closes what it finds still
    # open; with false it only warns in Telegram.
    "watchdog": {"flatten": True},
    # Copy each finished trade's average entry and exit into the desk's `my_fills`, so the desk's
    # real-versus-paper scorecard compares the broker's fills with its paper fills.
    "record_fills_in_desk": True,
    # Send a Telegram line for each order, fill and exit (uses TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID).
    "telegram": True,
    "live": {
        "enabled": False,
        # The exact live account number. The bridge refuses any other.
        "account": "",
        # The environment variable that must hold the phrase below, set in the shell that runs the bridge.
        "confirm_env": "IBKR_LIVE_CONFIRM",
        # Paper trading days (with orders sent, all finished cleanly) the bridge needs before live unlocks.
        # 10 is about two weeks.
        "min_paper_sessions": 10,
        # Real fills and real exits on paper before live: trades that filled and got out, at least one closed
        # at the out-by time and one that hit a stop or a target. And no mismatch between IBKR and the
        # bridge's ledger in the last min_paper_sessions sessions.
        "min_filled_trades": 10,
        "min_out_by_closes": 1,
        "min_stop_or_target_exits": 1,
        # Live caps on top of "limits"; the smaller wins. Tickets a day: 1 to start; the owner's rule allows up to
        # 3, and the bridge never sends more than 3 live whatever the settings say (LIVE_CEILINGS).
        "max_new_tickets_per_day": 1,
        "max_notional_per_ticket": 2000,
        # No fixed-dollar floor live: the floor is 75% of the account's high (min_net_liquidation_pct_of_high),
        # so a $1,500 account can trade and goes close-only under $1,125. A floor set here can only be higher
        # than the one in "limits" (the larger wins).
        # Live keeps its own ledger, so paper's tickets, day start and caps never mix with live's. Blank: next
        # to state_db, with "-live" added to the name (../data/broker-live.db). The live unlock still reads the
        # paper record from state_db.
        "state_db": None,
    },
}

LIVE_PHRASE = "I accept real-money risk"

# Live never goes past these, whatever settings.json says (the owner's rules).
LIVE_CEILINGS = {"max_new_tickets_per_day": 3}
# Live never waits longer than this for today's open before cancelling an unfilled entry (a pre-open entry left
# working can fill after a gap past the range, a trade the paper engine calls expired).
OPEN_UNKNOWN_LIVE_MAX = 2
# Limits where the larger value is the stricter one: floors and the half-size line.
FLOORS = frozenset({"min_net_liquidation", "min_net_liquidation_pct_of_high", "half_size_below_pct_of_high"})


def _merge(base: dict, over: dict) -> dict:
    out = copy.deepcopy(base)
    for k, v in over.items():
        out[k] = _merge(out[k], v) if isinstance(v, dict) and isinstance(out.get(k), dict) else v
    return out


@dataclass
class Settings:
    data: dict
    root: Path

    def __getitem__(self, key: str):
        return self.data[key]

    def path(self, key: str) -> Path | None:
        v = self.data.get(key)
        return None if v in (None, "") else (self.root / v).resolve()

    @property
    def live(self) -> bool:
        return self.data["mode"] == "live"

    def _values(self, key: str) -> list:
        """The key's value in "limits" and in the mode's own block ("paper" or "live"); None counts as not set."""
        block = self.data.get(self.data["mode"]) or {}
        return [v for v in (self.data["limits"].get(key), block.get(key)) if v is not None]

    def limit(self, key: str):
        """A cap: the smaller of "limits" and the mode's block wins. A floor goes to floor() instead."""
        if key in FLOORS:
            return self.floor(key)
        values = self._values(key)
        v = min(values) if values else None
        if self.live and key in LIVE_CEILINGS and v is not None:
            v = min(v, LIVE_CEILINGS[key])
        return v

    def floor(self, key: str):
        """A floor: the larger of "limits" and the mode's block wins, so a mode can tighten it, never loosen it."""
        values = self._values(key)
        return max(values) if values else None

    def open_grace(self) -> int:
        """Minutes after 9:30 ET an unfilled entry may wait for IBKR to give today's open: settings.json's value,
        never more than OPEN_UNKNOWN_LIVE_MAX live."""
        v = int(self.data["times"]["open_unknown_cancel_minutes"])
        return min(v, OPEN_UNKNOWN_LIVE_MAX) if self.live else v

    def state_path(self) -> Path:
        """This mode's ledger: state_db for paper; live's own file (live.state_db, or state_db with "-live")."""
        paper = self.path("state_db")
        if not self.live:
            return paper
        own = self.data["live"].get("state_db")
        return (self.root / own).resolve() if own else paper.with_name(f"{paper.stem}-live{paper.suffix}")

    def client_ids(self) -> dict[str, int]:
        base = int(self.data["client_id"])
        return {"run": base, "check": base + 1, "flatten": base + 2, "watchdog": base + 3}

    def desk_timezone(self) -> str:
        p = self.path("desk_config")
        if p and p.exists():
            return json.loads(p.read_text()).get("timezone", "America/New_York")
        return "America/New_York"


def load_settings(path: str | Path | None = None) -> Settings:
    p = Path(path) if path else Path(__file__).resolve().parent.parent / "settings.json"
    over = json.loads(p.read_text()) if p.exists() else {}
    data = _merge(DEFAULTS, over)
    if data["mode"] not in ("paper", "live"):
        raise ValueError(f'mode must be "paper" or "live", not {data["mode"]!r}')
    settings = Settings(data, p.parent.resolve())
    if settings.live and settings.state_path() == settings.path("state_db"):
        raise ValueError('"live.state_db" must not be the paper ledger "state_db": live keeps its own')
    return settings
