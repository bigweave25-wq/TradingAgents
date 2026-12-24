# The crypto research desk

Tests crypto trading ideas on real public prices, tries to prove them wrong, and paper trades only what survives.
**Switched off** (`"enabled": false` in `config.json`). It has no exchange account, no key and no order code. The
stock desk does not know it exists.

- [ARCHITECTURE.md](ARCHITECTURE.md): the ten parts and how they fit the stock desk.
- [RESULTS.md](RESULTS.md): what the first run found, failures included.

## Run it

On GitHub: **Actions**, then **Crypto research**, then **Run workflow**. Pick `research` (downloads prices, tests
every idea, about 10 minutes), `scan` (one look at the market now) or `report`.

On a computer with Python 3.12 or newer, from the `desk` folder:

```bash
python -m pip install -r crypto/requirements.txt
python -m crypto update      # download prices and funding, then check them
python -m crypto research    # test every idea and let the skeptic judge it
python -m crypto scan --force
python -m crypto report
python -m pytest crypto/tests
```

Everything it learns is in one file, `crypto/data/crypto.duckdb`. It is never committed: this repository is public
and the prices belong to the exchange.

## Each part, in plain words, and how to check it

| Part             | How it works                                                                                                                                                          | Check it yourself                                                                                                                                       |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Market data      | Asks Coinbase for hourly prices since 2019, page by page. Leaves out the hour still running. Throws out impossible hours and counts them. Marks hours with no trades. | `update` prints the count, the dates, the gaps, and how far the prices are from a second exchange, Bitstamp. Pick any hour and compare it with a chart. |
| Unusual activity | Compares each hour's volume and funding with the weeks before it.                                                                                                     | `scan --force`, then `report`: each flag gives its hour, so you can find the spike on a chart.                                                          |
| News             | Reads two public feeds (Cointelegraph and Decrypt) and counts hopeful and worrying words. Context only.                                                               | `report` shows the strongest headlines and their scores. Count the words.                                                                               |
| Strategies       | Each idea is a yes or no at the end of every hour: hold this coin?                                                                                                    | The rules are in plain words in RESULTS.md and in `strategies.py`.                                                                                      |
| Backtest         | Buys at the next hour's open, pays the fee and slippage both ways, never overlaps trades.                                                                             | `test_backtest.py` works small examples by hand. A flat price must lose exactly the costs.                                                              |
| Skeptic          | A second program with none of the first one's code repeats every trade, then asks ten questions. One "no" fails the idea.                                             | RESULTS.md lists all ten answers for each idea.                                                                                                         |
| Risk             | $200 daily loss stop, $500 an order, $3,000 in total. Refuses missing or negative numbers. Selling is always allowed.                                                 | `test_risk_paper_and_safety.py` compares it with the attached `risk_check` on every combination.                                                        |
| Paper account    | Starts with $3,000 of pretend money and fills like the backtest.                                                                                                      | A test checks that its trades match the backtest's.                                                                                                     |
| Telegram         | Uses the stock desk's bot. Needs two switches: `config.json` and `CRYPTO_DESK_TELEGRAM=on`.                                                                           | With either one off, `report` prints "Telegram: off".                                                                                                   |
| Daily report     | Repeats what is on file. It works out no result of its own.                                                                                                           | Every number in it is in the DuckDB file.                                                                                                               |

## The skeptic's ten questions

1. Does a second program make the same trades?
2. If the history is cut short, do past answers stay the same?
3. Are there at least 100 trades in at least 24 different months?
4. Does the average trade make money after costs, even at the low end of its likely range?
5. Did it make money both before July 2024 and after?
6. Do at least 75% of nearby settings make money too?
7. Does it survive buying an hour late, and double the slippage?
8. Does it beat 95% of random schedules with the same number and length of trades?
9. Is its return for the risk better than simply holding the coins?
10. After counting every idea and setting ever tried, is it at least 95% likely not to be luck, and not down to one coin?

These marks were set before the first run. Changing one is a rule change and belongs in a pull request.

## What it can't tell you

- **The coins were picked today.** Six coins that survived to 2026 flatter every buying idea.
- **The held-out years are not truly unseen.** The ideas are well known, and whoever wrote them knew roughly how
  crypto has done since 2019. Only forward paper trading is a clean test.
- **Slippage is assumed**, not measured: 0.05% a side for Bitcoin and Ethereum, 0.15% for the others. In a crash it would be worse,
  and that is exactly when the panic ideas buy.
- **Prices come from Coinbase, fees from Kraken's published list.** Your own venue may differ. Binance, which the
  attached code uses, refuses US servers, GitHub's included.
- **Equal money in each coin is evened out daily for free** in the portfolio figures, so they lean slightly generous.
- **Taxes are not counted.**

## Putting it on a schedule

Nothing is scheduled. The attached cron lines become:

```cron
0 * * * *  cd /desk && python3 -m crypto scan
0 2 * * *  cd /desk && python3 -m crypto update && python3 -m crypto research
0 7 * * *  cd /desk && python3 -m crypto report
```

They need a computer that is always on, and `"enabled": true`. Running `research` every night adds no new evidence
in a day; once a week is plenty. No step calls an AI, so none of them uses credits.
