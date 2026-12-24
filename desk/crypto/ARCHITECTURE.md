# The crypto research desk: architecture

A research desk for crypto that sits beside the stock desk. It reads public prices, tests ideas on them,
tries to prove the ideas wrong, and paper trades only what survives. It is **off by default**, has **no
exchange account, no trading key and no order code**, and changes nothing the stock desk does.

## The flow

```text
public exchange data ──► 1 market ──► DuckDB (one file) ◄── every experiment, pass or fail
                                         │
             ┌───────────────┬───────────┴───────────┐
        2 anomalies       3 news               4 strategies (ideas and their variants)
             │               │                        │
             │               │                  5 backtest (next-hour fills, fees, slippage)
             │               │                        │
             │               │                  6 validate (a second program, tries to break it)
             │               │                        │  only a PASS goes on
             │               │                  7 risk (its own file; can only say no)
             │               │                        │
             │               │                  8 paper (pretend fills, pretend money)
             └───────────────┴───────────┬────────────┘
                              10 daily report ──► 9 Telegram (off until switched on)
```

## The ten parts

| #   | Part               | File            | In plain words                                                                               |
| --- | ------------------ | --------------- | -------------------------------------------------------------------------------------------- |
| 1   | Market data        | `market.py`     | Downloads hourly prices through CCXT and stores finished hours only.                         |
| 2   | Anomalies          | `anomalies.py`  | Flags hours when volume or funding is far outside its own recent normal.                     |
| 3   | News and sentiment | `news.py`       | Reads public headlines and scores the words. Kept as context; it never triggers a trade.     |
| 4   | Strategies         | `strategies.py` | Turns each written idea, and variants near it, into exact buy and sell rules.                |
| 5   | Backtest           | `backtest.py`   | Replays a rule over the past, buying at the next hour's open and paying costs both ways.     |
| 6   | Validation         | `validate.py`   | A separate program that repeats every result its own way and looks for reasons to reject it. |
| 7   | Risk               | `risk.py`       | The dollar limits. It imports nothing from the strategies, so no strategy can loosen it.     |
| 8   | Paper trading      | `paper.py`      | Follows passed strategies forward with pretend money.                                        |
| 9   | Telegram           | `notify.py`     | Sends the report to the stock desk's bot, only when switched on.                             |
| 10  | Daily report       | `report.py`     | One short page: what was tested, what failed, what is unusual, what the paper account did.   |

`store.py` is the DuckDB file everything shares, `config.json` holds every setting, and `__main__.py`
is the command line.

## What is reused from the stock desk, and what is new

| Already on the desk                                     | How the crypto desk uses it                                                                                      |
| ------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| Telegram bot and its two secrets                        | The same bot, with messages marked CRYPTO RESEARCH.                                                              |
| Test run on every pull request (`tests.yml`)            | One more job, so a change that breaks a safety rule shows red.                                                   |
| Python research folders (`desk/quant`, `desk/intraday`) | Same layout: its own folder, requirements and tests.                                                             |
| The luck filter's idea (count every try)                | Same principle, applied to this desk's own experiment log.                                                       |
| Changelog (`desk/changelog`)                            | One entry.                                                                                                       |
| The $50,000 paper engine (`desk/src/exec`)              | **Not shared.** It is built for stock sessions, and mixing crypto in would blur the record the money gate reads. |
| The nightly crypto scan (`desk/src/flow/crypto.ts`)     | **Left alone.** It runs the stock recipes on daily crypto bars and keeps its own record.                         |
| `desk.yml` and the freeze                               | **Not touched.**                                                                                                 |

New here: hourly history in DuckDB, funding rates, the five crypto ideas, and the second program that
tries to break them.

## Where each attached snippet fits

| Snippet                 | Where it lives               | What was changed, and why                                                                                                                                      |
| ----------------------- | ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| CCXT download           | `market.py`                  | Kept its best line (`iloc[:-1]`, which drops the unfinished hour). Pages back years instead of 1,000 hours (42 days).                                          |
| Buy-the-drop test       | `strategies.py`, idea S0     | Same signal and timing. Adds costs, stops overlapping trades being counted as separate wins, and leaves room for a hold-out.                                   |
| `risk_check`            | `risk.py`                    | Same three limits ($200 daily loss, $500 an order, $3,000 total). Missing or negative numbers are refused, and selling to reduce a position is always allowed. |
| Five ideas prompt       | `strategies.py`, H1 to H5    | Written down before any backtest was run.                                                                                                                      |
| Skeptical review prompt | `validate.py`                | Each check in the prompt is a named test.                                                                                                                      |
| Three cron lines        | `scan`, `research`, `report` | One command each. Nothing is scheduled.                                                                                                                        |

## Rules the code enforces, not just promises

- **Public data only.** The exchange client refuses any key and can call only a short list of read methods.
  A test fails if order code appears anywhere in this folder.
- **No peeking ahead.** A signal uses finished hours and fills at the next hour's open. The validator also cuts
  the history short and checks that past signals do not change.
- **Real costs.** The default is Kraken Pro's published entry-tier taker fee (0.80% a side, read 2026-12-23) plus slippage.
- **Every experiment is logged** before its result is read, failures and variants included, and the pass mark
  gets harder as the count grows.
- **Nothing invented.** If a source can't be reached, the run says so and stops or skips that idea.
- **No AI calls**, so a run costs nothing in credits.

## Where it would run

The cron lines assume a computer that is always on. GitHub's own timer has missed most of its slots on the
stock desk, so it suits a run started by hand, not an hourly scanner. A home computer that stays awake
is free and fits the cron lines as written. Until that is chosen, every run is started by hand.
