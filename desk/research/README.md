# Market research

Research only. Five tests that need data this repository does not keep, started by hand from the Actions tab
(**Market research**, `.github/workflows/market-research.yml`, pick a task). It reads daily bars from Alpaca's
market data host and filings from the SEC's own hosts, and prints aggregate results. It places no orders,
talks to no broker, and touches no desk state, ledger or `desk.yml`. Bars and filings stay in memory for the run.

Every test but `rotation`, which has its own fixed rules, is **after costs** (5 bps slippage and 0.7 bps commission
each way; 5 bps per unit traded in the sleeves), split into a **dev half** and a **held-out half** (default: before / from 2022-01-01), and reports a 95%
range that resamples whole months so clustered trades do not look independent.

## The tasks

| Task           | Question                                                                     | Data                                                    |
| -------------- | ---------------------------------------------------------------------------- | ------------------------------------------------------- |
| `thirteenf`    | Does what the biggest funds hold and add help a mid or long hold?            | SEC 13F-HR filings; SEC fails-to-deliver files (CUSIPs) |
| `fundamentals` | Does a Buffett-style quality screen help, using figures as they were public? | SEC XBRL company facts                                  |
| `survivorship` | How much does today's stock list flatter the key tests?                      | Alpaca inactive assets and their daily bars             |
| `rotation`     | Does a monthly sector rotation with bonds and gold beat SPY?                 | Alpha Vantage monthly prices (the desk's free key)      |
| `gamma`        | Do dealer gamma and the options-flow lean say anything about the next days?  | Unusual Whales API history (paid API plan)              |

### thirteenf

Funds are matched by name on EDGAR (the run prints how many of the list matched), their 13F-HR filings from the
start date are read, and each filing counts **from the trading day after its filing date** (a 13F describes a
quarter end but is public up to 45 days later), so nothing here knows what the market did not. Signals per
stock and day: how many funds hold it, the sum of their portfolio weights in it, and how many funds' latest
filing is new in it or raised the shares by 25%+. They are tested two ways: as a filter on a base set of long
entries (a close above the prior 20-day high, above the 200-day, $10M+ a day) under three exit rules, and as a
monthly long-only sleeve of the top 30 against all liquid stocks and SPY. The trades that pass the 3+ funds filter
are also set against SPY over the same days.

Filings name a stock by its CUSIP, not its ticker. The two are matched with the SEC's own fails-to-deliver files,
which list both side by side twice a month (the fails themselves are not used). A stock with no matching CUSIP is
**not matched**, which is not the same as "not held": its entries are counted on their own line and are on neither
side of the filter. A stock whose older CUSIP can't be linked counts as not matched until the funds' next filings
carry the new one.

### fundamentals

Annual figures (net income, revenue, operating income, equity, long-term debt, shares) come from 10-K facts. Each
period uses the **first** filing of its figure (later filings restate it), and counts from the trading day after
that filing date. A stock needs five consecutive fiscal years. Quality = ROE 15%+, operating margin 15%+, long-term
debt to equity 0.5 or less, and profit in each of the five years; "quality and cheap" adds an earnings yield of 4%+
at that day's price. Tested as monthly equal-weight sleeves against all liquid stocks and SPY, and as a filter on the
same base entries.

### survivorship

Lists the US stocks Alpaca marks inactive (delisted, merged away, bankrupt), reads their daily bars, and reruns two
key tests on the survivors alone and on survivors plus the dead: the base long entries and a monthly momentum
sleeve (top 20 by 126-day return, liquid, above the 200-day). A trade or holding whose bars end is closed at the
last close seen.

### gamma

Needs the repository secret `UNUSUAL_WHALES_API_KEY` from an Unusual Whales **API** plan (the website
subscription alone has no API key; API Starter gives one year of history, Basic two). Reads daily greek exposure
for SPY, QQQ and IWM and the daily options-volume history of up to 50 large, liquid stocks, plus Alpaca daily
bars. Net gamma = call gamma minus the size of put gamma. Every row counts only from that day's close.

- **Gamma:** the next day's absolute move and range and the next 5 days' volatility after negative against
  positive gamma, split by recent volatility (is gamma only volatility in disguise?), with rank links before and
  after recent volatility, and the next-day return (does it say anything about direction?).
- **Sizing dial:** SPY at full size, or half size after negative gamma, after high recent volatility (the free
  stand-in), or after either, with 5 bps per change of size.
- **Options flow:** each stock's 5-day lean of the tape (bullish against bearish premium, or call against put
  premium or volume, whichever the feed gives) against its own 60-day normal, ranked in fifths each day; the next
  day and next 5 days, most bullish fifth minus most bearish, and the same lean as a filter on the base entries.

The window is one or two years, split at its midpoint into a dev half and a held-out half (the `split` input is
not used here). The feed's numbers are licensed: they stay in memory and the log shows aggregates only.

### rotation

The one strategy picked to prove. Its rules, pass mark and quit rule are fixed in [ROTATION.md](ROTATION.md), written
before the test was run, and the run ends in one of three verdicts: dropped, worth paper trading, or proven on history.
It ignores every setting below: a second version would be a new idea. It uses 14 of the free Alpha Vantage key's 25
calls a day, so run it once, and not on a day the key is already busy. If a month is missing or the prices don't add
up, it stops without a verdict and names the fund and the month. The service leaves out the part month in which a fund
began, so GLD, XLRE and XLC are measured from the first open of their first full month.

## Limits worth knowing

- The stock list is today's (`../intraday/universe.txt`), so even the "with dead stocks" run only adds back the
  dead stocks Alpaca still has bars for. A ticker reused by a newer company can mix two histories.
- The 13F fund list is a plain list of large names; passive index managers are left out on purpose. A fund that
  does not match by name is skipped, and the run says how many matched.
- Fundamentals use a handful of XBRL tags; a company that reports debt or revenue under another tag may be
  missing or read as having no debt. Financial companies fit these ratios badly.
- Short filings gaps, odd fiscal calendars and restated figures are handled by first print and five consecutive
  years, nothing cleverer.
- The gamma task covers one or two years only, and its stock list is today's large names. Its gamma figure is
  the feed's own estimate, built on the usual assumption about which side dealers are on.
- Sleeve returns assume daily equal-weight rebalancing inside each month (a small difference from drifting weights).

## Settings

`RESEARCH_TASK`, `RESEARCH_START`, `RESEARCH_END`, `RESEARCH_SPLIT`, `RESEARCH_FEED`, `RESEARCH_MAX_SYMBOLS`,
`RESEARCH_TOP_FUNDS`, `RESEARCH_MAX_DEAD` (the workflow inputs set them). Keys:
`ALPACA_API_KEY_ID`, `ALPACA_API_SECRET_KEY`; optional `SEC_CONTACT_EMAIL` for the SEC's required User-Agent;
`ALPHAVANTAGE_API_KEY` for `rotation`.

## Tests

```
python3 -m pip install -r research/requirements.txt
python3 -m pytest -q research/tests
```

They use made-up bars, filings and figures only: no network, no keys.
