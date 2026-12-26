# Monthly sector rotation: the rules, fixed before the test

Locked on 2026-12-25 (US Mountain time), before anyone ran these rules on real prices. This file was committed before the
code that tests it. A change to any number below makes a new idea, with its own count and its own test. It never
replaces this one. Research only: nothing here reaches the desk, its picks or its alerts.

## The strategy

| Part         | Rule                                                                                                                       |
| ------------ | -------------------------------------------------------------------------------------------------------------------------- |
| Can buy      | 11 US sector funds (XLK, XLF, XLV, XLE, XLI, XLY, XLP, XLU, XLB, XLRE, XLC), a Treasury bond fund (IEF), a gold fund (GLD) |
| Decides      | After the close on the last trading day of each month                                                                      |
| Picks        | The 3 sector funds with the best 12-month return, dividends included. A fund joins the ranking once it has 12 full months  |
| Trades       | At the next trading day's open. A sector is sold when it leaves the top 3 or its 12-month return is below zero             |
| Size         | 25% in each sector pick, 12.5% in bonds, 12.5% in gold                                                                     |
| Weak markets | An empty sector slot is split evenly between bonds and gold, up to 25% each. The rest is cash, which earns nothing         |
| Upkeep       | Only what changed is traded. All sizes are reset at the first open of each January                                         |
| Costs        | 0.10% of every buy and every sell                                                                                          |
| Never        | No borrowing and no short selling. If cash is short, the buys shrink                                                       |

## The test

- **Window:** 264 months, December 2004 to November 2026. The first decision is at the end of November 2004, the month
  the gold fund began. The end is fixed too, so running the test later changes nothing.
- **Against:** SPY with dividends, held throughout and charged no costs.
- **Halves:** through December 2015, and from January 2016.
- **Prices:** monthly figures with dividends and splits. Both sides are measured at month ends, so a drop inside a month
  that recovers by its end is not seen on either side.

## The pass mark

The four checks, all after costs:

1. It ends ahead of SPY in both halves.
2. It ends ahead of SPY with 2022 left out.
3. It ends ahead of SPY over the whole window with costs doubled to 0.20%.
4. Its worst drop is smaller than SPY's.

| Ending                  | When                                                 |
| ----------------------- | ---------------------------------------------------- |
| **Dropped**             | It fails any of the four checks                      |
| **Worth paper trading** | It passes all four, with a luck score below 3.6      |
| **Proven on history**   | It passes all four, with a luck score of 3.6 or more |

The luck score is the average monthly lead over SPY divided by its standard error. The bar is 3.6 because about 160
stock ideas have been tried, and the best of 160 worthless ideas scores about 2.7 by luck.

## The quit rule

Drop it at the first of these. There is no second version with adjusted settings.

- It fails any of the four checks on history.
- On paper, it is 10 points or more behind SPY at any month end from month 6 on.
- On paper, it is behind SPY after 24 months.

## Data note, added 2026-12-25

Nothing above this line has changed. The first run stopped before giving any result, because the price service leaves
out the part month in which a fund began: November 2004 for GLD, October 2015 for XLRE and June 2018 for XLC. Each of
those funds is now measured from the first open of its first full month. For gold that is the moment the test buys it,
so nothing is lost. For XLRE and XLC, the first 12-month return each is ranked on misses the overnight move into that
first full month, and they join the ranking when the rule says.
