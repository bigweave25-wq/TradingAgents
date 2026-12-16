# IBKR bridge: the desk's tickets, placed on Interactive Brokers

The desk (`desk/`) finds setups, sizes them through the Risk Desk and writes an **order ticket** for each
alert: symbol, side, shares, entry range, stop, two targets and an out-by time. Until now you copied
tickets into your broker app by hand. This bridge places them on an **Interactive Brokers paper account**
for you, with the stop and targets held at the broker, and closes everything by the out-by time.

It follows the setup in Humbled Trader's _Claude + IBKR API: Complete AI Trading Bot Guide_ (TWS paper on
port 7497, Python, a rules file, a repeating cycle, brackets, a forced close, Telegram), with one big
difference: the strategy, scanning and sizing already exist here. The desk's agents decide; this bridge
only executes, under hard limits no agent can change.

```text
desk (scan, Risk Desk, Ivan) --> tickets in desk/data/desk.db --> ibkr_bridge --> TWS / IB Gateway --> IBKR
                                                                 |
                                       fills --> desk my_fills (real vs paper scorecard), Telegram
```

The desk itself is unchanged: it still only simulates (`requirePaper` in `src/exec/adapter.ts`). The bridge
is a separate program you start yourself, on the computer where TWS runs.

**No computer to leave on?** [CLOUD.md](CLOUD.md) runs IB Gateway and the bridge on a small cloud server
every weekday by itself: it downloads the morning scan's encrypted ledger from GitHub, trades, and reports
to a Telegram bot that also takes `/status`, `/stop`, `/resume` and `/flatten` from your phone.

## Set up (about 20 minutes, once)

1. **Install TWS** (or IB Gateway) from interactivebrokers.com and log in to your **paper** account. In
   Account Management you can reset paper cash to something realistic, e.g. $50,000 to match
   `account.size` in `desk/config/desk.json`; the default $1,000,000 makes every result look small.
2. **Turn on the API** in TWS: File > Global Configuration > API > Settings:
   - tick **Enable ActiveX and Socket Clients**;
   - socket port **7497** (paper). Live is 7496; IB Gateway is 4002 paper, 4001 live;
   - add **127.0.0.1** to Trusted IPs;
   - untick **Read-Only API** only when you are ready for the bridge to send orders.
     Apply, OK. The first API order shows a TWS pop-up about API orders on a simulated account: accept it.
3. **Install Python 3.12+**, then from the repository folder:

   ```bash
   python -m venv .venv && source .venv/bin/activate     # Windows: .venv\Scripts\activate
   pip install -r desk/broker/requirements.txt
   cp desk/broker/settings.example.json desk/broker/settings.json   # then edit if needed
   ```
4. **Run the desk on this computer** so its ledger is here: `npm run desk -- scan` (see `desk/README.md`).
   The scheduled desk in GitHub Actions keeps its ledger in an encrypted cache, out of reach of your PC. Or
   point `"tickets_json"` in settings.json at a JSON list of tickets (paper only: live mode takes tickets
   only from the desk's ledger, and only for alerts the desk sent).
5. **Check the connection** (read-only, places nothing):

   ```bash
   cd desk/broker
   python -m ibkr_bridge check
   ```

   It shows the account, cash, buying power, positions and open orders, and refuses a non-paper account.

## Every trading day

```bash
npm run desk -- scan                          # before the open: today's alerts and tickets
cd desk/broker
python -m ibkr_bridge tickets                 # what would be sent, and why anything is skipped
python -m ibkr_bridge run                     # dry run: connects read-only, prints what it would do
python -m ibkr_bridge run --send              # sends, then manages every minute until flat
```

`run --send` from 8:00 AM ET until the last out-by time:

| When                                       | What the bridge does                                                                                                                                                                                                                          |
| ------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| From `place_from_ny` (8:00 ET)             | Sends each of today's tickets that passes every check: two brackets per ticket (one per target), stop-limit entry, DAY                                                                                                                        |
| After the open                             | Cancels an unfilled entry if the stock opened past the far end of the range: the paper engine calls that expired. If IBKR cannot give the opening price by 9:32 (no market data), the entry is cancelled too: the bridge does not trade blind |
| `no_new_entries_after` (1:30 PM desk time) | Cancels entries that never filled                                                                                                                                                                                                             |
| The ticket's out-by time (1:45 PM MT)      | Cancels what is left and closes the ticket's shares: a limit 1% through the last price, then 3%, then at market, a minute apart. Only that ticket's shares, never your other holdings                                                         |
| Once flat                                  | Records entry, exit and P&L in `desk/data/broker.db`, copies the fill to the desk's `my_fills`, and sends a Telegram line                                                                                                                     |

Other commands: `cycle` (one pass, for Task Scheduler or cron every few minutes), `flatten --send`
(cancel and close everything the bridge holds today, now; add `--all-sessions` for trades left from
earlier days; while `run` is running it asks `run` to do it), `watchdog` (after the out-by time: warn
about anything still open and, with `--send`, close it; the cloud server runs it at 3:50 PM ET),
`status` (what was sent and how it ended), `report` (the go-live scorecard: plumbing, win rate, average R,
P&L and entry slippage vs the trigger). `check` and `flatten` work while `run` is running. If TWS or the
Gateway drops the connection, `run` reconnects on its next pass; stops and targets stay at IBKR meanwhile.
`run --manage-only` sends nothing new and only closes trades left open from earlier days (the cloud server
uses it on a day with no morning ledger).

When the bridge closes a trade (out-by time, `/flatten`, the watchdog), it first checks the account still
holds the ticket's shares. If it holds fewer (you sold some by hand, say), it closes nothing, leaves the
stop and target at IBKR, and tells you in Telegram. If a close is rejected or cancelled at IBKR, the bridge
sends it again on its next pass. If one ticket cannot be flattened, the others still are, and the message
names the one left open.

Without market data the opening price cannot be read, so every entry still unfilled at 9:32 is cancelled.
A paper account uses the live account's market-data subscriptions. If `run` keeps saying "today's open
could not be read", most tickets will never fill: check your market-data subscriptions first.

Why the entry is a stop-limit: it fills the way the paper engine grades the ticket. Stop at the near end of
the range, limit at the far end: it fills at the open if the stock opens inside the range, fills when
price reaches the range if it opens short of it, and never above the far end.

Why two brackets: target 1 takes half off while a stop keeps guarding the other half. The stops live at
IBKR, so if your computer sleeps or the bridge crashes, the position is still protected. The out-by close
is the one step that needs the bridge running: keep the PC awake until then, or close it in TWS.

## The limits (plain code, `ibkr_bridge/safety.py`)

| Check                    | Default                                                                                                                                   |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------- |
| Account                  | paper mode trades only an account starting `DU`; anything else is refused                                                                 |
| Dry run                  | nothing is sent without `--send`; without it the connection is read-only                                                                  |
| Kill switch              | the desk's `npm run desk -- kill`, the desk's drawdown halt, or a file named `STOP` in `desk/broker/`: cancels entries, sends nothing new |
| Which tickets            | today's session only; bucket `core` (the morning plans the money gate scores)                                                             |
| Tickets a day            | 3, best idea first (the desk's score for the idea); tickets from a JSON file go in file order                                             |
| Per ticket               | 500 shares and $10,000                                                                                                                    |
| Per day                  | $25,000 of new entries                                                                                                                    |
| Day loss                 | close-only when the account is down 2% since the morning, or under its floor: 75% of its highest value, i.e. a 25% drop from the high (and, on paper only, $2,000). Nothing new, unfilled entries cancelled; after a withdrawal run `python -m ibkr_bridge reset-high` |
| Bad day                  | two trades that each lost more than 1.5R: no new tickets for the rest of the day                                                          |
| Pace                     | at most 30 orders an hour (a ticket is 6)                                                                                                 |
| Halts and big moves      | a stock halted now, or 15% or more from yesterday's close, is skipped (when IBKR's market data shows it)                                  |
| Shorts                   | off (`allow_short`): shorts stay off until the margin-account checks (borrow, SSR, day-trade rule) are built                              |
| Plans a bracket can't do | skipped: open-anchored entries, trailing or time exits, half size on gaps                                                                 |
| Repeats                  | each ticket is sent once: written to the ledger before sending, and checked against IBKR's orders and fills                               |
| One bridge               | a lock file stops a second bridge on the same computer; at startup IBKR is compared with the ledger                                       |

The desk's own Risk Desk (0.5% risk a trade, daily and weekly stops, losing-streak pause, earnings
blackout, and so on) has already sized and filtered every ticket before the bridge sees it.

## Going live (a cash account), in stages

1. **Weeks 1 to 2, paper.** Run `run --send` every trading day. This proves the plumbing: orders go in,
   fills come back, everything is flat by the out-by time. `python -m ibkr_bridge report` shows it.
2. **Live unlocks after 10 clean paper sessions with real trades.** The bridge refuses `cycle` and `run` in
   live mode until its own ledger shows all of these on paper:
   - at least 10 trading days with orders sent (`live.min_paper_sessions`), and no ticket left unfinished;
   - at least 10 trades that filled and got out (`live.min_filled_trades`), with at least one closed at
     the out-by time and one that hit a stop or a target (`live.min_out_by_closes`,
     `live.min_stop_or_target_exits`). Days where nothing filled prove nothing;
   - no mismatch between IBKR and the bridge's ledger in the last 10 paper sessions.

   Then live starts small: 1 ticket a day, at most $2,000 a ticket. Several
   traders on r/algotrading give that advice: start with the smallest amount that shows the strategy
   working, then scale up (see [RESEARCH.md](RESEARCH.md)).
3. **Scale up only after the desk's money gate passes** (`npm run desk -- status`): 50+ filled trades, a
   positive average R whose cautious floor clears zero, still positive with costs doubled, drawdown under
   the limit, and a return above SPY's. Two weeks is enough to test the plumbing, not the strategy: about
   10 to 30 trades can be luck either way. Raise the `live` caps in settings.json yourself when it passes.

Live is locked behind four switches, all required: `"mode": "live"`, `"live": {"enabled": true}`, your
exact account in `"live.account"`, and the environment variable `IBKR_LIVE_CONFIRM` set to
`I accept real-money risk` in the shell that runs the bridge. Port 7496 (TWS live) or 4001 (Gateway live).
Live mode caps the day at 1 ticket of at most $2,000 until you raise `live` limits on purpose.

Cash-account notes: shorts stay off (see Shorts above); buys settle T+1, so cash from a sale can't fund another buy until the next
day without a good-faith violation. The desk's sizing never reuses the day's proceeds, and each alert says how much settled
cash it needs (`src/risk/settled.ts`).

## Not built yet: options, and an AI that places trades

- **Options (calls and puts).** The desk shows an options idea on its strongest trend setups but marks it
  UNPROVEN: it never sizes, grades or tickets them, because there is no options data to test them on yet.
  Once it does, the bridge can place them the same way (an IBKR `Option` contract, long calls and puts
  only, limit at the mid). Buying calls or puts is allowed in a cash account at the most basic options
  level; selling them uncovered is not.
- **Agentic AI placing orders directly.** Deliberately not done. Here AI agents propose and argue (Rico,
  Ivan, the swarm), plain code sizes and vetoes, and the bridge executes only tickets that passed both.
  An LLM that calls `placeOrder` itself can be talked into anything by a news headline or a prompt
  injection in a Reddit post. The safer pattern, used here: AI writes the plan, code enforces limits.

## Research notes: other ways to connect

| Route                                         | Notes                                                                                                                                                                     |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **ib_async** (used here)                      | The community-maintained successor of ib_insync, after its author died in 2024. Sync and asyncio APIs over TWS/IB Gateway. The usual recommendation on r/algotrading      |
| ibapi (IBKR's official Python client)         | Same socket API, callback style: more code for the same thing                                                                                                             |
| IBKR Client Portal / Web API                  | REST, no TWS needed but a gateway login that expires; IBeam automates it. Fine for a server, more moving parts                                                            |
| IB Gateway in Docker + IBC                    | For running unattended on a server: IBC handles login and the daily restart. Next step if you want this off your PC                                                       |
| NautilusTrader, QuantConnect LEAN, backtrader | Full frameworks with IBKR adapters. Strong, but they bring their own strategy and backtest model; the desk already has both                                               |
| Webull OpenAPI                                | Official, stocks and options, needs an approved developer application. A Webull connector is also linked to your Claude account. A Webull adapter would reuse `orders.py` |
| Alpaca                                        | The easiest paper trading API (free, options too). The desk already uses Alpaca's free market data                                                                        |

Common advice from traders who run these bots: paper for weeks before real money; keep stops at the
broker, not in the script; a paper account shares the live account's market-data subscriptions (none means
delayed data); TWS restarts once a day, so reconnect; and mind IBKR's pacing limits on historical data.
Quotes and links: [RESEARCH.md](RESEARCH.md).

## Tests

```bash
pip install pytest
python -m pytest desk/broker/tests
```

The tests use a fake broker and tickets made by the desk's own `buildTicket`, so a change to the ticket
format on the TypeScript side shows up here.
