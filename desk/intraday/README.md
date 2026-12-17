# Intraday research

Research only. Minute-bar tests of day-trade ideas, started by hand from the Actions tab
(**Intraday research**, `.github/workflows/intraday-research.yml`). It reads market data and prints
aggregate results. It places no orders, talks to no broker, and touches no desk state, ledger or
`desk.yml`.

## What it does

1. Daily bars for the stocks in `universe.txt` (tickers only) give every day that **gapped up** at least
   `min_gap` percent at the open (known at 09:30), with a $5+ price and $5M+ a day traded.
2. For those stock-days only, that day's 1-minute bars are fetched (regular session, split adjusted).
3. Each idea runs on each day. Long only. Entry is the open of the bar after a signal bar's close (no
   look-ahead); stops are checked before targets inside a minute; costs are 5 bps slippage and 0.7 bps
   commission each way.
4. Aggregates are printed (and written to the job summary): no ticker, no price, no trade date.

## The ideas

| Family    | What it tests                                                                                                                                                                        |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `orb`     | Opening-range breakout: range of the first 1/5/15/30 minutes, entry bars of 1/5/15 minutes, exit at the close or 2R, with and without "close above VWAP" (VWAP side, skip the open). |
| `gapgo`   | Gap-up day trade: gap of 4% or 10%+, first-5-minute volume at 10x a normal 5 minutes (a stock in play), price $5 to $50, break of the first 5 minutes' high, above VWAP.             |
| `gappb`   | The same gap-up stocks, entered on a micro pullback (a dip bar above VWAP, then a close above the dip's high), stop under the dip.                                                   |
| `momo`    | Intraday momentum breakout on 1/5/15/60-minute bars: close above the previous 20 bars' high and above VWAP.                                                                          |
| `control` | Buy 5 minutes in, sell the close: the yardstick.                                                                                                                                     |

The report also splits each picked idea by **stock in play** and by **top-down trend** (the prior close above
its 5-, 21- and 63-day averages: week, month, quarter), and shows the best setting per family picked on the
dev half only and then judged on the held-out half.

## Not tested, and why

- **A news catalyst**: no news history is saved. Alpaca's news feed could be added.
- **4-hour bars as a trade time frame**: a regular session holds under two of them. Higher time frames are
  used as context (the top-down flag), not as an entry frame.
- **Shorts**: long only (the account is too small to short).
- **Gap-downs and stocks that never gapped**: only gap-up days are candidates.
- The universe is today's liquid names, so survivors only; small-cap runners that later died are missing.

## Notes

- Feed: `sip` is tried first and falls back to `iex` by itself if the plan refuses it. On IEX, volumes are a
  few percent of the real ones, so the first-5-minute test is shaky; the header says which feed ran.
- Rate: the free plan allows 200 calls a minute; the client paces itself. About 5 minutes per 1,000 stock-days.
- This repository is public, so the run log and job summary are public: they hold the aggregate table only.
- Bars live in memory for one batch and are never written anywhere.
- Tests (`python3 -m pytest -q intraday/tests`, run from `desk/`) use made-up bars; CI runs them.
