# First run: no idea passed

Six rules were tested on hourly prices for six coins, January 2019 to December 23, 2026. **None passed, so the
paper account holds cash.** Every number here comes from the run below; none is typed in from anywhere else.

- **Fees decide it.** At a small account's published rate (0.80% a side on Kraken Pro) a round trip costs about 1.7% to 1.9%.
  The buy-the-drop code makes 0.2% a trade before costs and loses 1.64% after them. It still loses at a 0.10% fee.
- **Closest: the 20-day breakout (H2).** It answered nine of ten questions with yes, and made money on average even after costs. It failed because
  after 31 tries there is about a one in three chance that a result this good is luck.
- **Its details look worse than its average.** Ten of its 210 trades made all the profit. Since July 2024 the
  account following it lost 12%, though just holding the coins lost 42%.
- **The panic idea (H3) does beat random timing**, so the bounce looks real. It is smaller than the fees.

One change was made after the first look at results: the luck test. As first written it borrowed its yardstick from
the desk's own tries, and the ideas that bleed fees stretched it so far that nothing could ever have passed. It now uses the
textbook spread for worthless ideas. H2 failed that question both ways, and no verdict changed.

The buying rules and the other nine questions are as they were in the branch's first commit, before any price was read.

Run 2026-12-24T00:20:21+00:00. Data code `20fe621ea136`, program code `994a5612b323`: the same two codes give the same numbers. 31 ideas and settings tried. The skeptic's own program repeated all of them: 0 trades differed.

## The attached buy-the-drop code, exactly as sent

No costs, and overlapping signals each counted.

| Prices           | Dates                    | Signals | Average | Won |
| ---------------- | ------------------------ | ------- | ------- | --- |
| last 1,000 hours | 2026-11-12 to 2026-12-23 | 12      | -0.275% | 50% |
| whole history    | 2019-01-01 to 2026-12-23 | 650     | +0.344% | 57% |

## Every idea, after costs

| Idea                                       | Verdict | Trades | Won | Average trade | Before costs | Total | Worst fall | Just holding       |
| ------------------------------------------ | ------- | ------ | --- | ------------- | ------------ | ----- | ---------- | ------------------ |
| S0 Buy a 2% hourly drop (attached snippet) | FAIL    | 6,308  | 24% | -1.64%        | +0.20%       | -100% | -100%      | +1,204%, fell -80% |
| H1 Follow the trend                        | FAIL    | 335    | 15% | +3.66%        | +5.58%       | +136% | -84%       | +1,204%, fell -80% |
| H2 Buy a 20-day breakout                   | FAIL    | 210    | 40% | +8.98%        | +10.98%      | +988% | -59%       | +1,204%, fell -80% |
| H3 Buy a panic on heavy volume             | FAIL    | 1,031  | 38% | -1.03%        | +0.81%       | -91%  | -91%       | +1,204%, fell -80% |
| H4 Buy when traders pay to bet against it  | FAIL    | 178    | 39% | -1.54%        | +0.15%       | -79%  | -83%       | +1,366%, fell -76% |
| H5 Hold only from 21:00 to 23:00 UTC       | FAIL    | 15,525 | 6%  | -1.74%        | +0.07%       | -100% | -100%      | +1,204%, fell -80% |

## S0: Buy a 2% hourly drop (attached snippet)

**Why it might work:** A sharp fall can overshoot when people are forced to sell, and then bounce.

**Buy:** The hour closes more than 2% below the hour before. Buy at the next hour's open.

**Sell:** Sell 4 hours later, at the open.

**Verdict: FAIL**

| The skeptic asked                         | Answer | Detail                                                     |
| ----------------------------------------- | ------ | ---------------------------------------------------------- |
| Same trades from a second program         | yes    | 0 of 6308 differ                                           |
| No peeking ahead                          | yes    | 0 of 12 cut-short replays changed the past                 |
| Enough trades                             | yes    | 6308 trades in 96 months (needs 100 in 24)                 |
| Makes money after costs                   | NO     | average -1.64%, low end -1.75%                             |
| Works on held-out years too               | NO     | before -1.60%, held out -1.76%                             |
| Not one lucky setting                     | NO     | 0% of nearby settings make money (needs 75%)               |
| Survives slower fills and double slippage | NO     | an hour late -1.73%, double slippage -1.89%                |
| Better than random timing                 | yes    | beats 100% of random schedules (needs 95%)                 |
| Better than just holding                  | NO     | return for risk -7.03 against 0.81                         |
| Not luck or one coin                      | NO     | 0% after counting 31 tries (needs 95%); no coin made money |

**On the held-out dates alone:** -99% with a worst fall of -99%, against -42% for just holding.

**Without its 10 best trades:** -1.67% a trade.

Average trade at cheaper fees: low-fee venue 0.10% -0.26%; maker 0.40% -0.85%; stock desk's crypto fee 0.25% -0.56%.

By coin: BTC/USD -1.51% over 538; DOGE/USD -1.69% over 967; ETH/USD -1.59% over 941; LINK/USD -1.66% over 1571; LTC/USD -1.63% over 1259; SOL/USD -1.71% over 1032.

| Setting tried                        | Trades | Average trade | Total | Worst fall |
| ------------------------------------ | ------ | ------------- | ----- | ---------- |
| dropPct 2, hold 4 (the written idea) | 6,308  | -1.64%        | -100% | -100%      |
| dropPct 1.5, hold 4                  | 10,885 | -1.70%        | -100% | -100%      |
| dropPct 3, hold 4                    | 2,410  | -1.45%        | -100% | -100%      |
| dropPct 2, hold 2                    | 6,999  | -1.69%        | -100% | -100%      |
| dropPct 2, hold 8                    | 5,411  | -1.64%        | -100% | -100%      |

## H1: Follow the trend

**Why it might work:** Crypto has no earnings to anchor its price, so buyers tend to chase what is already rising, and moves run on.

**Buy:** The UTC day closes above its 100-day average. Buy at the next hour's open.

**Sell:** The day closes at or below its 100-day average.

**Verdict: FAIL**

| The skeptic asked                         | Answer | Detail                                                                         |
| ----------------------------------------- | ------ | ------------------------------------------------------------------------------ |
| Same trades from a second program         | yes    | 0 of 335 differ                                                                |
| No peeking ahead                          | yes    | 0 of 12 cut-short replays changed the past                                     |
| Enough trades                             | yes    | 335 trades in 73 months (needs 100 in 24)                                      |
| Makes money after costs                   | NO     | average +3.66%, low end -2.63%                                                 |
| Works on held-out years too               | yes    | before +5.09%, held out +0.67%                                                 |
| Not one lucky setting                     | yes    | 100% of nearby settings make money (needs 75%)                                 |
| Survives slower fills and double slippage | yes    | an hour late +3.80%, double slippage +3.43%                                    |
| Better than random timing                 | NO     | beats 87% of random schedules (needs 95%)                                      |
| Better than just holding                  | NO     | return for risk 0.47 against 0.81                                              |
| Not luck or one coin                      | NO     | 22% after counting 31 tries (needs 95%); biggest coin's share of the gains 39% |

**On the held-out dates alone:** -3% with a worst fall of -41%, against -42% for just holding.

**Without its 10 best trades:** -3.22% a trade.

Average trade at cheaper fees: low-fee venue 0.10% +5.13%; maker 0.40% +4.50%; stock desk's crypto fee 0.25% +4.81%.

By coin: BTC/USD +10.10% over 50; DOGE/USD -0.20% over 38; ETH/USD +8.00% over 62; LINK/USD +1.70% over 63; LTC/USD -0.67% over 72; SOL/USD +3.49% over 50.

| Setting tried               | Trades | Average trade | Total | Worst fall |
| --------------------------- | ------ | ------------- | ----- | ---------- |
| days 100 (the written idea) | 335    | +3.66%        | +136% | -84%       |
| days 50                     | 451    | +4.38%        | +722% | -66%       |
| days 75                     | 396    | +4.39%        | +296% | -79%       |
| days 150                    | 233    | +8.95%        | +200% | -79%       |
| days 200                    | 187    | +10.65%       | +171% | -77%       |

## H2: Buy a 20-day breakout

**Why it might work:** A new high draws attention and forces short sellers to buy back, which can start a longer run.

**Buy:** The day closes above the highest price of the 20 days before it.

**Sell:** The day closes below the lowest price of the 10 days before it.

**Verdict: FAIL**

| The skeptic asked                         | Answer | Detail                                                                         |
| ----------------------------------------- | ------ | ------------------------------------------------------------------------------ |
| Same trades from a second program         | yes    | 0 of 210 differ                                                                |
| No peeking ahead                          | yes    | 0 of 12 cut-short replays changed the past                                     |
| Enough trades                             | yes    | 210 trades in 66 months (needs 100 in 24)                                      |
| Makes money after costs                   | yes    | average +8.98%, low end +0.47%                                                 |
| Works on held-out years too               | yes    | before +13.88%, held out +0.51%                                                |
| Not one lucky setting                     | yes    | 100% of nearby settings make money (needs 75%)                                 |
| Survives slower fills and double slippage | yes    | an hour late +9.02%, double slippage +8.74%                                    |
| Better than random timing                 | yes    | beats 100% of random schedules (needs 95%)                                     |
| Better than just holding                  | yes    | return for risk 0.91 against 0.81                                              |
| Not luck or one coin                      | NO     | 68% after counting 31 tries (needs 95%); biggest coin's share of the gains 26% |

**On the held-out dates alone:** -12% with a worst fall of -48%, against -42% for just holding.

**Without its 10 best trades:** -1.09% a trade.

Average trade at cheaper fees: low-fee venue 0.10% +10.51%; maker 0.40% +9.85%; stock desk's crypto fee 0.25% +10.18%.

By coin: BTC/USD +12.60% over 39; DOGE/USD +7.38% over 21; ETH/USD +9.62% over 42; LINK/USD +4.26% over 42; LTC/USD +5.99% over 37; SOL/USD +14.98% over 29.

| Setting tried                        | Trades | Average trade | Total   | Worst fall |
| ------------------------------------ | ------ | ------------- | ------- | ---------- |
| enter 20, exit 10 (the written idea) | 210    | +8.98%        | +988%   | -59%       |
| enter 10, exit 5                     | 379    | +2.09%        | +256%   | -69%       |
| enter 30, exit 15                    | 156    | +11.55%       | +897%   | -64%       |
| enter 55, exit 20                    | 108    | +14.14%       | +465%   | -65%       |
| enter 20, exit 20                    | 155    | +15.88%       | +1,545% | -64%       |

## H3: Buy a panic on heavy volume

**Why it might work:** A big fall on very heavy volume often means forced selling. Once it runs out, the price can recover.

**Buy:** The hour falls 3% or more on at least 3 times the past week's average hourly volume.

**Sell:** Sell 24 hours later, at the open.

**Verdict: FAIL**

| The skeptic asked                         | Answer | Detail                                                     |
| ----------------------------------------- | ------ | ---------------------------------------------------------- |
| Same trades from a second program         | yes    | 0 of 1031 differ                                           |
| No peeking ahead                          | yes    | 0 of 12 cut-short replays changed the past                 |
| Enough trades                             | yes    | 1031 trades in 93 months (needs 100 in 24)                 |
| Makes money after costs                   | NO     | average -1.03%, low end -1.55%                             |
| Works on held-out years too               | NO     | before -0.85%, held out -1.47%                             |
| Not one lucky setting                     | NO     | 0% of nearby settings make money (needs 75%)               |
| Survives slower fills and double slippage | NO     | an hour late -1.30%, double slippage -1.27%                |
| Better than random timing                 | yes    | beats 100% of random schedules (needs 95%)                 |
| Better than just holding                  | NO     | return for risk -0.94 against 0.81                         |
| Not luck or one coin                      | NO     | 0% after counting 31 tries (needs 95%); no coin made money |

**On the held-out dates alone:** -54% with a worst fall of -54%, against -42% for just holding.

**Without its 10 best trades:** -1.35% a trade.

Average trade at cheaper fees: low-fee venue 0.10% +0.37%; maker 0.40% -0.24%; stock desk's crypto fee 0.25% +0.06%.

By coin: BTC/USD -1.64% over 120; DOGE/USD -0.67% over 176; ETH/USD -1.51% over 178; LINK/USD -0.05% over 216; LTC/USD -1.54% over 205; SOL/USD -1.12% over 136.

| Setting tried                                   | Trades | Average trade | Total | Worst fall |
| ----------------------------------------------- | ------ | ------------- | ----- | ---------- |
| dropPct 3, hold 24, volume 3 (the written idea) | 1,031  | -1.03%        | -91%  | -91%       |
| dropPct 2, hold 24, volume 3                    | 1,752  | -1.37%        | -99%  | -99%       |
| dropPct 4, hold 24, volume 3                    | 614    | -0.61%        | -66%  | -66%       |
| dropPct 3, hold 24, volume 5                    | 597    | -0.84%        | -67%  | -67%       |
| dropPct 3, hold 12, volume 3                    | 1,131  | -1.58%        | -97%  | -97%       |
| dropPct 3, hold 48, volume 3                    | 941    | -0.80%        | -84%  | -86%       |

## H4: Buy when traders pay to bet against it

**Why it might work:** Very low funding means the futures crowd is leaning short. If the price turns, they must buy back.

**Buy:** The 3-day average funding rate is under the lowest 5% of its past 90 days.

**Sell:** Sell 72 hours later, at the open.

**Verdict: FAIL**

| The skeptic asked                         | Answer | Detail                                                     |
| ----------------------------------------- | ------ | ---------------------------------------------------------- |
| Same trades from a second program         | yes    | 0 of 178 differ                                            |
| No peeking ahead                          | yes    | 0 of 12 cut-short replays changed the past                 |
| Enough trades                             | yes    | 178 trades in 49 months (needs 100 in 24)                  |
| Makes money after costs                   | NO     | average -1.54%, low end -2.78%                             |
| Works on held-out years too               | NO     | before -1.41%, held out -1.74%                             |
| Not one lucky setting                     | NO     | 0% of nearby settings make money (needs 75%)               |
| Survives slower fills and double slippage | NO     | an hour late -1.73%, double slippage -1.64%                |
| Better than random timing                 | NO     | beats 24% of random schedules (needs 95%)                  |
| Better than just holding                  | NO     | return for risk -0.66 against 0.84                         |
| Not luck or one coin                      | NO     | 0% after counting 31 tries (needs 95%); no coin made money |

**On the held-out dates alone:** -48% with a worst fall of -59%, against -40% for just holding.

**Without its 10 best trades:** -2.55% a trade.

Average trade at cheaper fees: low-fee venue 0.10% -0.15%; maker 0.40% -0.75%; stock desk's crypto fee 0.25% -0.45%.

By coin: BTC/USD -1.59% over 74; ETH/USD -1.51% over 104.

| Setting tried                     | Trades | Average trade | Total | Worst fall |
| --------------------------------- | ------ | ------------- | ----- | ---------- |
| hold 72, pct 5 (the written idea) | 178    | -1.54%        | -79%  | -83%       |
| hold 72, pct 2.5                  | 120    | -1.32%        | -58%  | -62%       |
| hold 72, pct 10                   | 285    | -1.21%        | -86%  | -89%       |
| hold 24, pct 5                    | 413    | -1.60%        | -97%  | -97%       |
| hold 168, pct 5                   | 114    | -1.16%        | -62%  | -75%       |

## H5: Hold only from 21:00 to 23:00 UTC

**Why it might work:** Studies have reported that Bitcoin rose most late in the UTC day, after US stock markets close.

**Buy:** Buy at the 21:00 UTC open, every day.

**Sell:** Sell at the 23:00 UTC open.

**Verdict: FAIL**

| The skeptic asked                         | Answer | Detail                                                     |
| ----------------------------------------- | ------ | ---------------------------------------------------------- |
| Same trades from a second program         | yes    | 0 of 15525 differ                                          |
| No peeking ahead                          | yes    | 0 of 12 cut-short replays changed the past                 |
| Enough trades                             | yes    | 15525 trades in 96 months (needs 100 in 24)                |
| Makes money after costs                   | NO     | average -1.74%, low end -1.78%                             |
| Works on held-out years too               | NO     | before -1.72%, held out -1.77%                             |
| Not one lucky setting                     | NO     | 0% of nearby settings make money (needs 75%)               |
| Survives slower fills and double slippage | NO     | an hour late -1.79%, double slippage -1.96%                |
| Better than random timing                 | yes    | beats 100% of random schedules (needs 95%)                 |
| Better than just holding                  | NO     | return for risk -29.59 against 0.81                        |
| Not luck or one coin                      | NO     | 0% after counting 31 tries (needs 95%); no coin made money |

**On the held-out dates alone:** -100% with a worst fall of -100%, against -42% for just holding.

**Without its 10 best trades:** -1.75% a trade.

Average trade at cheaper fees: low-fee venue 0.10% -0.35%; maker 0.40% -0.95%; stock desk's crypto fee 0.25% -0.65%.

By coin: BTC/USD -1.61% over 2914; DOGE/USD -1.85% over 2030; ETH/USD -1.60% over 2914; LINK/USD -1.80% over 2737; LTC/USD -1.80% over 2914; SOL/USD -1.84% over 2016.

| Setting tried                      | Trades | Average trade | Total | Worst fall |
| ---------------------------------- | ------ | ------------- | ----- | ---------- |
| hold 2, hour 21 (the written idea) | 15,525 | -1.74%        | -100% | -100%      |
| hold 2, hour 20                    | 15,521 | -1.75%        | -100% | -100%      |
| hold 2, hour 22                    | 15,525 | -1.79%        | -100% | -100%      |
| hold 1, hour 21                    | 15,521 | -1.77%        | -100% | -100%      |
| hold 4, hour 21                    | 15,528 | -1.73%        | -100% | -100%      |

## The prices behind it

| Coin     | From       | To         | Hours  | Hours with no trades | Longest gap | Typical difference from Bitstamp |
| -------- | ---------- | ---------- | ------ | -------------------- | ----------- | -------------------------------- |
| BTC/USD  | 2019-01-01 | 2026-12-23 | 69,920 | 16                   | 5 hours     | 0.017% over 2,016 hours          |
| ETH/USD  | 2019-01-01 | 2026-12-23 | 69,921 | 15                   | 5 hours     | 0.023% over 2,016 hours          |
| LTC/USD  | 2019-01-01 | 2026-12-23 | 69,919 | 17                   | 5 hours     | 0.056% over 2,016 hours          |
| LINK/USD | 2019-06-01 | 2026-12-23 | 65,656 | 656                  | 551 hours   | 0.076% over 1,511 hours          |
| SOL/USD  | 2021-06-01 | 2026-12-23 | 48,358 | 410                  | 311 hours   | 0.035% over 1,512 hours          |
| DOGE/USD | 2021-05-31 | 2026-12-23 | 48,694 | 98                   | 63 hours    | 0.061% over 1,344 hours          |
