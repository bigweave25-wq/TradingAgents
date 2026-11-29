# Day trading scanner

A morning scanner for a watch list. It gives each alert an **entry**, a **stop loss** and a **target**,
logs every alert to a **paper trading journal**, grades it once the session has traded, and can
**backtest** the same rules on past prices before you trust them.

It places no orders. It is a research and practice tool, not financial advice.

## Setup

Needs Node.js 22.18 or newer (it runs the TypeScript directly) and a Tauric API key for prices
([tauric.ai/signup](https://tauric.ai/signup)). Nothing to install beyond the repository.

```bash
export TAURIC_API_KEY=...        # your key
npm run scanner -- scan          # or: node scanner/src/cli.ts scan
```

Behind an HTTPS proxy, Node's `fetch` needs `NODE_USE_ENV_PROXY=1` to use it.

## Each morning: `scan`

```bash
npm run scanner -- scan
```

1. Grades yesterday's alerts in the journal against the session that followed them.
2. Scans every symbol in [`watchlist.json`](watchlist.json) on the last finished daily bar.
3. Prints the strongest setups (up to `maxAlerts`) and logs them to `scanner/data/journal.jsonl`.

```text
Symbol  Side  Setup      Entry    Stop  Target  R:R  Shares   Risk $
------  ----  --------  ------  ------  ------  ---  ------  -------
AAPL    LONG  breakout  359.91  355.80  368.13  2:1     121  $497.31

AAPL: buy stop at 359.91; close 358.54 is above the 20d (349.04) and 50d (343.27) averages, near its 20d high 360.83; ATR 8.23
```

Running it twice on the same morning logs nothing twice. `--no-log` prints without logging, and
`--symbols NVDA,AMD` scans other symbols for one run.

### The setups

All levels come from the daily bars up to the last close, so they are ready before the open.

| Setup           | When                                                                                        | Entry                                      |
| --------------- | ------------------------------------------------------------------------------------------- | ------------------------------------------ |
| breakout long   | close above the 20-day average, which is above the 50-day, and within 3% of the 20-day high | buy stop just above yesterday's high       |
| breakdown short | the mirror image: a downtrend closing near its 20-day low                                   | sell-short stop just below yesterday's low |

- **Stop:** `stopAtr` Average True Ranges (ATR, a normal day's move) from the entry.
- **Target:** `targetR` times the stop distance (2:1 by default).
- **Shares:** sized so that a stop-out loses `riskPerTradePct` of `accountSize`, and never more shares than the account can pay for.
- **Exit:** these are day trades. A position that reaches neither the stop nor the target is closed at the close.
- **Filters:** stocks under `minPrice` or below `minAvgVolume` shares a day are skipped.

## The paper trading journal

```bash
npm run scanner -- journal   # every alert, its outcome, and the running results
npm run scanner -- review    # grade open alerts without scanning
```

Each alert is one JSON line in `scanner/data/journal.jsonl` (git ignores it), with its plan and, once
graded, its outcome: `no_fill`, `target`, `stop`, `close` (flat at the close) or `gap_skip` (opened
beyond the target), the fill and exit prices, the result in R (multiples of the planned risk), and the
paper profit or loss.

## Backtest before you trust it

```bash
npm run scanner -- backtest                     # last 2 years
npm run scanner -- backtest --years 5 --trades trades.csv
npm run scanner -- backtest --from 2022-01-01 --to 2024-12-31
```

The backtest walks forward one day at a time. Each morning it plans only from the bars before that
day, keeps the strongest `maxAlerts` alerts across the watch list as the live scan does, and grades
each with **the same code the journal uses**. It reports the win rate, the average and total R, the
profit factor, the worst run of losses (drawdown) and the paper P&L, overall and by setup, symbol and
year. `--trades` writes every graded alert to a CSV file.

### How a day is graded, and why there are two numbers

Prices are daily bars (Tauric serves only about 100 recent 15-minute bars, too few for a backtest).
A daily bar does not say whether the high or the low came first, so:

- The entry fills at the entry price, or at the open if the stock opened beyond it.
- The **main result** assumes the worst whenever the bar is ambiguous: a day that touched both the
  stop and the target counts as a stop-out.
- The **upper bound** assumes every ambiguous move went the trade's way.

The truth lies between them. When they are far apart, as with a tight stop, the daily bars cannot
settle the question, and only intraday data or live paper trading can.

Slippage (`slippageBps`) is charged on the entry and on stop and close exits, and
`commissionPerShare` on both sides.

### What the first backtest showed

Over the 3 years to 2026-11-27 on the default watch list, the default rules **lost money**:

| Stop, target              | Main result    | Upper bound    |
| ------------------------- | -------------- | -------------- |
| 0.5 ATR, 2R (the default) | −0.32R a trade | −0.06R a trade |
| 1 ATR, 1.5R               | −0.09R a trade | −0.06R a trade |
| 1 ATR, 1R, longs only     | −0.09R a trade | −0.06R a trade |

These simple breakout rules show no edge on these stocks. Change the rules or settings and test
again before you act on any alert, and keep some years out of your tuning to check against: settings
tuned to the same history they are tested on look better than they will trade.

Other limits: prices are split and dividend adjusted, the watch list is today's (stocks that did
well are more likely to be on it), and past results do not predict future ones.

## Settings

Any of these can go under `settings` in `watchlist.json`:

| Setting                  | Default            | Means                                             |
| ------------------------ | ------------------ | ------------------------------------------------- |
| `sides`                  | `["long","short"]` | which directions to look for                      |
| `maxAlerts`              | 5                  | alerts a morning, strongest first                 |
| `stopAtr`                | 0.5                | stop distance in ATRs                             |
| `targetR`                | 2                  | target as a multiple of the stop distance         |
| `entryBufferAtr`         | 0.05               | entry this many ATRs past yesterday's high or low |
| `trendFast`, `trendSlow` | 20, 50             | moving averages that define the trend             |
| `breakoutLookback`       | 20                 | days for the high or low to break                 |
| `nearExtremePct`         | 3                  | how close to that high or low the close must be   |
| `atrPeriod`              | 14                 | days in the ATR                                   |
| `minPrice`               | 5                  | skip stocks under this price                      |
| `minAvgVolume`           | 1,000,000          | skip stocks trading fewer shares a day            |
| `accountSize`            | 100,000            | paper account for sizing                          |
| `riskPerTradePct`        | 0.5                | % of the account risked per trade                 |
| `slippageBps`            | 5                  | slippage per market fill, in basis points         |
| `commissionPerShare`     | 0                  | commission per share, each side                   |

## Run it every morning

With cron, at 8:45 New York time on weekdays:

```cron
CRON_TZ=America/New_York
45 8 * * 1-5  cd /path/to/TradingAgents && TAURIC_API_KEY=... node scanner/src/cli.ts scan >> scanner/data/scan.log 2>&1
```

## Tests

```bash
npm run test:scanner
```
