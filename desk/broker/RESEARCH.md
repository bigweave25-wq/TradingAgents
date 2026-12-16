# What traders report: IBKR bots, paper versus live, and Claude-built bots

Read December 16, 2026, from the Reddit threads and pages linked below. These are quotes from strangers:
useful as warnings, not as proof. Scores are Reddit upvotes when read.

## Paper versus live on IBKR

- **IBKR's paper fills are, if anything, worse than live.** "IB paper trading will buy at ask and sell at
  offer… Live trading you can typically get close to midpoint… That is, live execution is better than
  paper execution." [10] ([r/algotrading](https://www.reddit.com/r/algotrading/comments/16iakj9/ib_paper_trading_vs_real_spy_market_orders/))
- **One team measured it and found paper close to live.** After 85 days of paper and their first 39 buys
  and 36 sells live, fill rate, slippage and execution time were "within 1-2% of what we had measured".
  They tracked three numbers: share of orders filled before their 30-second cancel, slippage on buys and
  sells separately, and execution time. A reply: it depends on liquidity; "getting in and out of GME is
  certainly not going to be the same as of QQQ".
  ([r/interactivebrokers](https://www.reddit.com/r/interactivebrokers/comments/1m8j9hr/super_happy_we_chose_ibkr_for_our_algo_trader/))
- **Where paper lies: thin stocks, market orders, stops hit by wicks.** "Fill assumptions in low volume
  assets that do not represent true fills. If you're trading a large cap stock or ETF this is negligible."
  [13] "If you do market orders, then there is going to be a big difference. Do limit orders." [3] "I have
  seen my SL taken out in live, but does not on same data on papertrade." [1]
  ([r/algotrading](https://www.reddit.com/r/algotrading/comments/1rj6q4w/paper_to_live_what_changes/))
- **One month of paper profits isn't proof.** A post claiming $25K to $250K in 30 paper days got "Absolutely,
  order the Bugatti now." [125] and "1 month isn't enough… you don't post… number of trades, win rate,
  sharpe ratio" [60]. Most upvoted practical advice: "start with a smaller amount like 2.5k… then slowly
  scale up" [27]; "start with the minimum dollar amount that demonstrates the strategy" [12].
  ([r/algotrading](https://www.reddit.com/r/algotrading/comments/1r0h13s/am_i_ready_to_go_full_live_1_month_of_constant/))

## Running a bot on IBKR

- **Use ib_async.** "yeah, ib_insync maintainer died :/ ib_async is now the one to use." "Paper orders will
  be a bit flaky… the order does not actually reach an exchange." "I personally would not trust to submit an
  order live from a script created entirely by AI without testing it thoroughly… on a paper account."
  ([r/interactivebrokers](https://www.reddit.com/r/interactivebrokers/comments/1u272sg/anyone_running_a_python_bot_with_ib_insync/))
- **The daily restart and weekly logout are the main pain.** "you have to make sure the app is running after
  it auto logs out every sunday." "The auto log offs are very annoying and dangerous if you have open
  positions… I used the IBC Docker image… it still fails on two logins per week." "You cannot be logged in
  to paper and live at the same time." "An API trade authorization form I had to sign once IBKR noticed I
  was using automated trades."
  ([r/interactivebrokers](https://www.reddit.com/r/interactivebrokers/comments/1vfj06i/for_people_using_ibkr_api_for_automated_trading/))
- **An exit lost in a restart.** "The gateway did its daily restart while I had an exit order queued. The
  reconnect took 4 minutes, the order never got resent, and I sat in the position overnight." With 23/5
  trading, the market is now open through that restart window.
  ([r/interactivebrokers](https://www.reddit.com/r/interactivebrokers/comments/1ydlbab/ib_gateway_restarts_every_night_235_starts_sunday/))
- **IB Gateway 10.50.** IBKR asked Gateway users to upgrade to 10.50 by December 15, 2026; users report
  10.50.1f and 10.51.1c hang at the daily restart when run headless.
  ([r/IBKR_Official](https://www.reddit.com/r/IBKR_Official/comments/1x6m3gd/daily_restart_bug_in_ib_gateway_1050/))
  Paper Gateway re-logins fail every second day for some, who now restart the container daily instead.
  ([r/IBKR_Official](https://www.reddit.com/r/IBKR_Official/comments/1v6xpzh/ib_gateway_daily_autorestart_paper_account/))

## Claude-built trading bots

- Top answer [107]: "I used Claude to completely code my complex algo. BUT, I have years of trading
  experience and was already profitable with a manual system… If you don't already have an edge… you'll lose
  even more money with an algo." Another lost $700 following Claude's "highly likely" direction on 1DTE
  options. ([r/algotrading](https://www.reddit.com/r/algotrading/comments/1srt3nl/has_anyone_tried_algo_trading_with_claude_if_yes/))
- **IBKR's own Claude connector keeps a human in the loop.** "Claude and ChatGPT do not place trades
  directly. Instead: trade instructions appear in the AI Instructions tab… The investor reviews, edits… or
  discards them." It reads positions, balances, trades and market data through the Claude connector
  directory. ([IBKR Traders' Insight](https://www.interactivebrokers.com/campus/traders-insight/ibkr-toolbox/how-to-connect-claude-ai-and-chatgpt-to-your-ibkr-account/))

## What the bridge does about each

| Reported problem                                   | In the bridge                                                                                                                                                                             |
| -------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Market orders slip; paper lies on thin stocks      | Entries are stop-limit with a hard ceiling; the out-by close is a limit order first, market only on the third try; the desk only trades stocks over $5 and 1M shares a day                |
| A stop or exit lost when the gateway restarts      | Stops and targets are bracket legs held by IBKR, good until cancelled, not by the script; day trades are flat by 1:45 PM MT, long before the nightly restart                              |
| One month of paper profit mistaken for an edge     | `report` separates plumbing from results and says when a sample is too small; the desk's money gate asks for 50 trades                                                                    |
| Untested AI-written order code                     | Dry run and read-only connection by default; tests with a fake broker; paper account check                                                                                                |
| Start live small                                   | Live unlocks only after 10 clean paper sessions with 10 real trades; then 1 ticket a day, $2,000 a ticket; close-only after a 2% down day                                                 |
| Measure paper against live like the team above did | `report` shows entry slippage in cents and R; fills also go to the desk's real-versus-paper scorecard                                                                                     |
| The flatten at out-by needs the bridge running     | On the cloud server a separate watchdog checks IBKR at 3:50 PM ET and closes what is left, even if the bridge died. On a PC: keep it awake until 1:45 PM MT, or close the position in TWS |
