# AI Stock Desk Blueprint: 10-Agent Day Trading System

Nov 29, 2026 · @Ryan Weaver

> This is my plan.

## Bottom line

Build a 10-agent research desk that finds intraday setups, sends you alerts with entry, target and stop, and grades itself after every session. You place every real trade yourself.

The honest odds: in the largest studies of retail day traders, roughly 97% of those who kept at it lost money. So this desk is built to prove or kill each idea cheaply on paper first. Real money comes only after a strategy beats fees and slippage out of sample for months.

What makes it different from most retail and AI systems is not a secret signal. It is discipline: a skeptic agent whose job is to kill ideas, a journal of every mistake, hard risk limits no agent can override, and a rule that nothing goes live on backtest results alone.

## Why most day trading systems fail

Most fail for the same seven reasons, and each one becomes a rule in this desk.

| Failure               | What the evidence says                                                                                                                                                                                 | Rule it becomes here                                                          |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------- |
| Most day traders lose | Of Brazilians who day traded 300+ days, 97% lost money and 1.1% earned more than minimum wage (Chague et al.). In Taiwan, under 1% were reliably profitable after fees (Barber et al. 2014)            | Paper first, for months. Real money only after the gates in Testing           |
| Overtrading           | In Nof1's Alpha Arena, 4 of 6 AI models lost money, and early results were dominated by trading costs as agents over-traded (Protos, Forklog). Your LifeCity sim logged 3,262 paper trades in 30 days  | A hard daily trade budget, cooldowns and a stop-for-the-day rule, all in code |
| Overfitting           | Testing many variants and keeping the best one inflates results; Bailey, Borwein, López de Prado and Zhu show how to estimate that risk (PBO paper)                                                    | Walk-forward tests, a locked holdout, and a count of every variant tried      |
| Edges fade once known | Published stock signals earned 26% less out of sample and 58% less after publication (McLean and Pontiff)                                                                                              | Assume any popular setup is crowded until our own data says otherwise         |
| Ignoring costs        | A replication of a popular opening-range breakout paper matched its gross result but came out near zero after costs (replication)                                                                      | Every test charges spread, slippage and fees                                  |
| Following the crowd   | Robinhood herding into attention-grabbing stocks was followed by about -4.7% 20-day returns (Barber et al.). 56% of StockTwits finfluencers were "antiskilled" and had more followers (Kakhbod et al.) | Social buzz is a warning flag first, a signal only if tests prove it          |
| Hype and scams        | The SEC warns that pump-and-dumps run through social media and group chats (SEC)                                                                                                                       | No stocks under $5 or thin volume; promoted tickers are blocked               |

One more trap is specific to AI: an LLM has read about past market moves, so a backtest of an LLM's judgment on old dates is contaminated by look-ahead bias. Only code-defined rules get backtested. The AI agents are judged on forward results only.

The $25,000 pattern day trader rule is gone. FINRA replaced it with intraday margin rules effective June 4, 2026, but brokers may keep the old rule until October 20, 2027 (FINRA Notice 26-10). Ask your broker which rule your account follows.

## The 10 agents and who reports to whom

Five scouts propose, two checkers challenge, one manager decides what reaches you, and two learners improve the playbooks. Plain code, not AI, owns the data feed, the risk limits and the scoreboard, so no agent can talk its way past them.

An idea reaches your phone only after it survives the timing check, the skeptic and the Risk Desk. Every result then feeds the film room and the lab.

| Agent                        | Job                                                                                                                                            | What it can't do                  |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------- |
| 1. Hank, Regime              | Labels each day risk-on, risk-off, choppy or no-trade. Blocks entries for 30 minutes after Fed and CPI releases                                | Propose trades                    |
| 2. Dex, News                 | Builds the 5 to 10 "stocks in play" by 7:15 AM MT: gaps, earnings, 8-K filings, upgrades                                                       | Trade a name that isn't in play   |
| 3. Zoe, Buzz                 | Tracks X and Reddit mentions. Flags hype spikes and promoted tickers                                                                           | Start a trade on buzz alone       |
| 4. Rico, Tape                | Intraday setups on stocks in play: opening-range breakouts, VWAP reclaims, trend days. Flat by the close                                       | Hold overnight                    |
| 5. Jess, Swing               | 1 to 2 day holds, added in phase 3 once day trades are graded                                                                                  | Hold past 2 days                  |
| 6. Sam, Entry timing (new)   | Confirms the trigger really fired: a close past the level, volume above normal, a tight spread. Cancels if price already ran halfway to target | Change a stop or target           |
| 7. Ivan, Skeptic             | Writes the bear case. Looks for crowding, news already priced in, hype                                                                         | Approve anything                  |
| 8. Marcus, Portfolio manager | Ranks survivors, spends the daily trade budget on the best one or two, writes your alert                                                       | Override the Risk Desk            |
| 9. Coach, Film room (new)    | After the close, reviews every trade and every skipped idea: what a better entry, exit or pass would have looked like                          | Change a playbook directly        |
| 10. Theo, Backtest lab       | Backtests code rules, runs walk-forward tests, counts every variant tried                                                                      | Pass a fix that fails the holdout |

Kept from your Stocks N Stuff plan: Hank, Dex, Zoe, Rico, Jess, Ivan, Marcus, Theo, the Risk Desk and the scoreboard. New for day trading: Sam and Coach, aimed at the two problems you saw, bad timing and too many trades. Maggie, Walter, Priya and Nadia sit on the bench until the longer-hold phase.

## How the desk learns and improves itself

The desk improves by grading every idea against one number, then changing one rule at a time only when the lab proves the change helps.

The one number: average profit per trade in R after costs, where 1R is the amount risked on that trade. A strategy that makes +0.2R per trade over 100 trades is working; one at -0.05R is not, whatever its win rate. Max drawdown is a guardrail: a change that lifts R but deepens drawdown past the limit fails.

What runs in the background, every trading day:

1. During market hours: the data engine streams prices and posts, the agents file tickets, and a paper account takes every ticket that passes the gate, so the scoreboard fills even while you're at work.
2. 4:15 PM MT, film room: Coach grades every trade and every skipped idea. For each it records how far price went for and against it (max favorable and adverse excursion), whether the entry was early or late, and whether the exit left money on the table.
3. Overnight, the lab: Theo reruns every code-rule strategy on the newest data, plus a walk-forward test: tune on one window, test on the next, slide forward, repeat.
4. Sunday, weekly review: Coach proposes at most one fix per agent, Ivan argues against it, and Theo tests it. A fix that passes becomes a challenger in the tournament below. Every change goes in a changelog.
5. Monthly: agents are graded A to D on their last 50 calls. A D agent is benched, so the system shrinks to what works.

Built-in fixes for too many trades:

- A daily trade budget: 3 alerts a day to start, set by the Risk Desk, not the agents
- One entry per stock per day, and no re-entry after a stop-out
- After 2 losing trades in a day, the desk stops alerting until tomorrow
- A 30-minute cooldown after any loss
- A trade must expect at least 2 times its round-trip cost, or it's skipped

Built-in fixes for bad timing:

- No entries in the first 5 minutes after the open, when spreads are widest
- No new day trades after 1:30 PM MT, so there's time to exit before the close
- The lunch lull (about 9:30 to 11:30 AM MT) is off unless the lab proves a setup works there
- Sam requires a candle close past the level on above-normal volume, not just a touch
- Hank can call a no-trade day, and on those days the desk sends nothing
- Coach tracks which half-hour of the day each setup wins in, and the lab tests trimming the losing windows

The skipped ideas matter as much as the taken ones. If the desk keeps passing on setups that would have won, Coach flags the filter as too strict.

### The extra layer: champion versus challengers

The smartest way to change rules is a standing tournament, so the desk never bets its live alerts on an untested idea.

1. The champion is the current best rule set. It is the only one that sends you alerts.
2. 3 to 5 challengers run at once, each a copy of the champion with one change, or two only when they belong together (for example a new entry and its matching stop). One change at a time is how you learn what actually helped.
3. Same history, same costs: every challenger replays the same years and paper trades the same live days as the champion, so the comparison is fair.
4. Promotion needs a real margin, not a lucky streak. The lab counts every challenger ever tried and discounts the winner for it (a deflated Sharpe ratio, from the overfitting research above). With day trades that usually means 100+ trades before a verdict.
5. Then a shadow period: a winning challenger paper trades beside the champion for at least 4 weeks. It takes over only if it still wins.
6. The vault: the most recent 2 years of history stay sealed until a challenger is about to be promoted, then get one final check. A challenger that fails the vault is retired, and its idea can't come back for 3 months.

You see one line on Sundays: which challengers are running, which one is ahead, and whether anything is up for promotion. As built, the league promotes on its own, but only with a forward record of the challenger's own (20+ graded shadow ideas, no worse than the champion's, with a cautious floor above zero). A new champion trades at half size for its first 10 ideas, and Telegram tells you. Promotions change paper alerts only.

## What an alert looks like on your phone

Every alert spells out exactly what to do, in plain words you can act on between meetings. This example is made up; XYZ is not a real pick.

```text
DAY TRADE (paper) from Rico + Dex
BUY XYZ between $41.80 and $42.10
STOP: sell everything if it trades at $41.30
TARGET: sell half at $42.90, the rest at $43.70
OUT BY: 1:45 PM MT no matter what
SIZE: 62 shares = $50 at risk (0.5% of $10,000)
CONFIDENCE: Medium. Setup grade B, 38 graded calls, +0.18R average
WHY: Beat earnings, gapped up 6%, held above its opening range on 3x normal volume
IVAN SAYS: Market is choppy today and gaps like this fade about half the time
[Paper trade it]  [Pass]  [Kill switch]
```

| Field             | What it tells you                                                                          |
| ----------------- | ------------------------------------------------------------------------------------------ |
| Type and source   | Day trade, 1 to 2 day hold or longer; paper or real; which agents agree                    |
| Entry             | A price range. If price is already past it, the alert expires on its own                   |
| Stop              | The price where you're wrong and get out. Every alert has one, no exceptions               |
| Target            | Where to take profit, often in two steps. Always at least 2 times the distance to the stop |
| Out by            | The time stop. Day trades are flat before the close                                        |
| Size              | Shares, worked out from your account size and the Risk Desk's risk per trade               |
| Confidence        | The setup's real graded record, not the AI's opinion of itself                             |
| Why and Ivan says | One line for the case, one line against it                                                 |

The Risk Desk works out the share count, so you never do math on the fly. When you place the trade in Webull, enter the stop as a stop order right away, so a meeting can't stop you from getting out.

On puts and other options: start with shares only. A bought put can expire worthless, losing 100% of what you paid; options lose value every day just from time passing, and their bid-ask spreads are wider. Webull also requires options approval on your account. Once the share alerts have a graded record, the desk can add defined-risk put alerts, sized so the most you can lose equals the same dollar risk as a share trade.

## Risk limits

Start by risking 0.5% of the account per trade, a quarter of the 2% in your earlier Desk plan, because day trades come more often and a novice's first months are the most expensive.

| Starting account | Risk per trade (0.5%) | Stop for the day (1.5%) | Stop for the week (3%) | Most in one stock (25%) | Back to paper at (8% drawdown) |
| ---------------- | --------------------- | ----------------------- | ---------------------- | ----------------------- | ------------------------------ |
| $5,000           | $25                   | $75                     | $150                   | $1,250                  | $400                           |
| $10,000          | $50                   | $150                    | $300                   | $2,500                  | $800                           |
| $15,000          | $75                   | $225                    | $450                   | $3,750                  | $1,200                         |
| $20,000          | $100                  | $300                    | $600                   | $5,000                  | $1,600                         |

The rest of the Risk Desk's rules, all in code:

- Every trade has a stop and an out-by time before it's allowed
- At most 3 alerts a day and 2 open day trades at once
- No stocks under $5, under 1 million shares of average daily volume, or with wide spreads
- No margin or borrowing at first
- Hitting the daily or weekly stop switches the desk to watch-only until the next period
- An 8% drop from the account's high puts the desk back on paper until you restart it
- Risk per trade can rise to 1% only after 100 graded real trades with positive R, and only when you say so
- A kill switch on your phone stops all alerts at once

Cash or margin account: a cash account has no day-trade count, but sale proceeds take one business day to settle, so with $5,000 you can only trade settled cash. A margin account now falls under FINRA's intraday margin rule, though Webull may still apply the old $25,000 pattern day trader rule until October 2027. Ask Webull which rule your account uses before going live.

## Testing before real money, including a time machine

Nothing touches real money until it passes a historical replay, then months of live paper trading, then a stretch where you paper trade the alerts yourself.

### The time machine: a point-in-time replay

Yes, the desk can be dropped into a past year and made to trade day by day, seeing only what was knowable that morning. The replay engine feeds it one day (or one minute) at a time, records every ticket, grades it the next day, and moves on. At the end of each simulated quarter, Coach reviews the mistakes and proposes one rule change.

How far back it can go depends on the data:

- Day trades need minute bars, which reach back to about 2000 for a full set of US stocks including delisted ones (FirstRate Data: 16,322 tickers, 7,000+ delisted, from January 2000), or to 2016 with Alpaca's data
- Swing and longer holds can use daily bars back to 1950, delisted stocks included (Norgate Diamond, $787.50 a year; back to 1990 for $630)
- So 1980 works for the longer-hold strategies, not for day trades. For day trades the useful history is 2000 to now, which still covers the dot-com crash, 2008, the 2020 crash and 2022

Four rules keep the replay honest:

1. Include dead companies. Testing only on today's survivors makes every strategy look better. The data must include stocks that later went bankrupt or delisted.
2. The AI already knows what happened. A model asked about March 2020 knows the crash is coming. So the replay grades code rules only. When AI agents join a replay, tickers are swapped for codes, dates are hidden and prices rescaled, and their results still count as weak evidence. Only results from after the model's training cutoff, meaning live paper trading, count as proof.
3. Charge real costs. Start by assuming 0.05% slippage per side on liquid stocks, doubled in the first 15 minutes, plus fees, and raise it if live paper fills come in worse.
4. Lock a holdout. The most recent 2 years are sealed. Coach's fixes are tuned on older years and checked on the next year; a fix is kept only if it also helps the sealed years, tested once at the end. Every variant tried is counted, so the lab can discount lucky winners.

### The path to real money, with gates

1. Build (December): data feed, Risk Desk, scoreboard, replay engine. Gate: one full week running with no crashes and every ticket logged.
2. Replay and backtest: code-rule strategies on 2000 to 2024 minute data. Gate: positive average R after costs in walk-forward tests, and better than random entries with the same stops.
3. Shadow paper trading, about 3 months: the desk trades a paper account live; nothing reaches your phone. Gate: 100+ graded trades, positive R after costs, drawdown under 8%.
4. Alerts to your phone, about 3 months: you paper trade the alerts yourself in Webull. Gate: your fills land close to the desk's, which proves the alerts are usable while you work.
5. Small real money: start with $5,000 even if you have $20,000 ready, at 0.5% risk per trade. You place every order yourself in Webull. Gate to add money: 100 real trades with positive R.
6. Orders through the bridge (decided 2026-12-16): AI decides, code enforces, the bridge executes within locks. The desk itself still never places orders. The bridge is a separate program under desk/broker: it places the desk's tickets on an Interactive Brokers paper account by itself, under hard limits in plain code that no AI can change, and the bridge bot takes /stop from your phone. Live money needs every live switch turned on by you, on purpose, after the gates above.

## Where an edge might come from

These are five bets to test, not promises; expect most to fail, and the desk is built to find that out cheaply.

| Hypothesis                          | Why it might work                                                                                                                                                                      | How the lab tests it                                                                | Kill it if                                                 |
| ----------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| 1. Breakouts only on stocks in play | An opening-range breakout study on US stocks found the edge concentrated in "stocks in play" (Zarattini, Barbon and Aziz), but a replication on indexes went to about zero after costs | Replay 2000 to 2024 on Dex's in-play list only, with full costs                     | Average R after costs is at or below zero over 200+ trades |
| 2. Late-day market momentum         | The market's first half-hour return predicted its last half-hour return in SPY from 1993 to 2013 (Gao, Han, Li and Zhou)                                                               | Test SPY and QQQ entries at 1:30 PM MT, exit at the close, on years after 2013 only | It stopped working after publication                       |
| 3. Fade the herd                    | Robinhood herding was followed by about -4.7% over 20 days, and betting against antiskilled finfluencers earned about 1.2% a month out of sample (Kakhbod et al.)                      | Use Zoe's hype spikes as a do-not-buy filter on the other setups first              | The filter doesn't raise the other setups' R               |
| 4. Fewer, better trades             | Over-trading and costs sank most AI traders in Alpha Arena                                                                                                                             | Compare R per trade with budgets of 1, 3 and 5 trades a day                         | More trades earn more R after costs                        |
| 5. Faster reading of messy news     | An AI can read a long 8-K or earnings release in seconds and judge whether guidance is better or worse than the headline                                                               | Score Dex's read against the next 1 to 2 days of price, forward only                | No better than a coin flip after 100 calls                 |

Anything that works will likely fade as others find it, so the lab keeps retesting winners every month, and a setup that slides to a D grade gets benched automatically.

## Data feeds, apps and what they cost

You can start for almost nothing: Alpaca's free paper account and data, SEC filings and a Telegram bot cover phases 1 to 3. Paid feeds come in only when a test needs them.

| Tool                         | What it's for                                                                          | Cost                                                                                                                                                    | When                                                                               |
| ---------------------------- | -------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| Alpaca                       | Paper trading account plus market data; history back to 2016                           | Free plan: real-time from one exchange (IEX, about 2.5% of volume), 30 live symbols. Algo Trader Plus: all US exchanges, unlimited symbols, $99/mo      | Free now; $99 plan once the replay needs full data                                 |
| Webull OpenAPI               | Your broker; API can place orders and stream US stock data                             | No API fee; needs $100 net account value and an application, reviewed in 1 to 2 business days (Webull). Real-time data may need a separate subscription | Phase 6, one-tap orders                                                            |
| TradingView                  | The popular charting site you were thinking of; can send alerts to the desk by webhook | Free plan: charts and 3 price alerts, no webhooks. Essential $14.95/mo with webhooks; Plus $34.95; Premium $69.95                                       | Free for charts now; Essential if you want your own chart alerts to reach the desk |
| Massive, formerly Polygon.io | Real-time data and 20+ years of history                                                | Stocks Advanced $199/mo                                                                                                                                 | Only if Alpaca's data falls short                                                  |
| yfinance                     | Free Yahoo Finance data for quick research                                             | Free, but unofficial; Yahoo rate-limits it, its terms restrict use, and it breaks when Yahoo changes (Massive's comparison)                             | Notebooks only, never the live desk                                                |
| X API                        | Zoe's posts and mentions                                                               | Pay per use since February 2026: about $0.005 per post read, capped at 3 million reads a month. 10,000 reads is about $50                               | After Zoe's free sources prove useful                                              |
| Reddit Data API              | Zoe's Reddit mentions                                                                  | Free for approved non-commercial use, about 100 requests a minute; approval is now manual even for personal projects (summary)                          | Apply early; it may take weeks or be refused                                       |
| SEC EDGAR                    | 8-K filings, insider Form 4s, earnings releases                                        | Free                                                                                                                                                    | From day one                                                                       |
| Norgate Data                 | Daily bars with delisted stocks, for longer-hold replays                               | $630/yr from 1990, $787.50/yr from 1950                                                                                                                 | Phase 3, when Jess joins                                                           |
| FirstRate Data               | Minute bars from 2000, delisted stocks included                                        | Price not listed; one-time purchase                                                                                                                     | Before the day-trade replay                                                        |
| Telegram bot                 | Alerts to your phone with buttons                                                      | Free                                                                                                                                                    | From day one                                                                       |
| Claude API                   | The agents' thinking                                                                   | Pay per use; the build sets a hard daily spending cap                                                                                                   | From day one                                                                       |
| Cloud server                 | Keeps the desk running all day                                                         | Small servers are roughly $5 to $20/mo                                                                                                                  | Phase 1                                                                            |

I couldn't open Reddit's own pages from here. Third-party guides say Reddit stopped taking new public-access requests on October 31, 2026, so check its developer portal before counting on it.

Open-source code to start from, not reinvent:

| Repo                                | Use it for                                                                                                                                            |
| ----------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| TauricResearch/TradingAgents        | A multi-agent trading framework with analyst, bull and bear researcher, trader and risk roles; supports Claude. Its own README says it's for research |
| backtrader or vectorbt              | Backtesting: backtrader for event-by-event replays, vectorbt for fast parameter sweeps (comparison list)                                              |
| NautilusTrader or QuantConnect LEAN | Heavier engines that run the same code in backtest and live; worth it only if the simple stack hits limits                                            |
| Lumibot                             | Same code for backtest and live trading across brokers                                                                                                |

A Lovable app fits as the dashboard: scoreboard, agent grades, today's alerts and the kill switch, reading from the desk's database. It shouldn't run the trading logic; that belongs in tested code on the server.

## Who does what: Claude Code, regular Claude and Claude Duet

Claude Code builds and runs the desk, regular Claude is the strategy room, and Claude Duet keeps watch and keeps you posted.

| Part                                        | Its job                                                                                                                                                                                                                            | What it can't do                                                                                           |
| ------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| Claude Code                                 | Writes the code in a GitHub repo, with tests for the Risk Desk, the locked scoreboard and the paper-only guard. Runs the replay, the nightly lab and the server setup. The agents inside the desk are Claude API calls it wires up | Decide what goes live; every phase stops for your OK                                                       |
| Regular Claude, your Stocks N Stuff project | Deep dives: reading a weekly review with you, researching a new setup, rewriting an agent's playbook. Its 6:08 AM pre-market briefing keeps running until the desk's own scan replaces it                                          | Watch the market all day                                                                                   |
| Claude Duet                                 | Reads the desk's daily recap and Sunday review emails, flags anything off in your morning brief and check-ins, tracks each phase's gate as a task, and nudges you when a step is yours                                             | Watch prices in real time; check-ins run every 3 hours, so time-sensitive alerts come from the desk itself |
| The desk's Telegram bot                     | Pushes each trade alert to your phone the moment it fires, with Paper trade it, Pass and Kill switch buttons; email as backup                                                                                                      | Place a real order without your tap                                                                        |

No Claude places, changes or cancels a trade: no AI model ever gets a broker call. AI decides, code enforces, the bridge executes within locks. The desk itself still never places orders; the bridge is a separate program under desk/broker, on a paper account until you turn on every live switch yourself. Any other real order is yours, in Webull.

Changes to paste into your existing Claude Code build prompt (the one saved in Stocks N Stuff), so you don't start over:

1. Make day trading the first strategy: Rico, Dex, Hank, Zoe and Ivan first; Maggie, Walter, Priya and Nadia benched until later
2. Add Sam (entry timing) and Coach (film room) as described here
3. Change risk to 0.5% per trade, 1.5% daily and 3% weekly stops, max 3 alerts a day, plus the timing windows and cooldowns
4. Add the replay engine with delisted-stock data, cost modeling and the sealed 2-year vault
5. Add the champion and challenger tournament with variant counting
6. Add a Webull adapter behind the same paper-only guard, for phase 6 only

## LifeCity AI, your first 30 days, and how you can help

What to reuse from LifeCity AI: the city dashboard look, the daily email brief format, the WARDEN risk gate idea (now the Risk Desk) and its train-versus-holdout History lab. Don't reuse its results. Its latest brief shows 3,262 paper trades in 30 days at a 47% hit rate, with demo growth tilting results toward wins and made-up prices instead of real history, so its +$21,214 isn't evidence. Later it can display the desk's real scoreboard.

First 30 days:

- [ ] Open a free Alpaca paper trading account (yours to sign up for)
- [ ] Apply for Reddit API access now, since approval can take weeks or be refused
- [ ] Ask Webull three things: does my account still use the $25,000 day trade rule, what does options approval need, and am I eligible for the OpenAPI
- [ ] Paste the build prompt, with the six changes above, into Claude Code and finish phase 0
- [ ] Get FirstRate Data's price for minute bars before the replay phase
- [ ] Make a free TradingView account and look at each alert's chart there

How you can help the desk get better:

- Tap Paper trade it or Pass on every alert, even when you're busy. Your taps show which alerts are usable during a workday
- When you pass, add a few words ("in a meeting", "already ran"). Coach reads them
- Spend 10 minutes on Sundays with the weekly review, and check any promotion (a new champion starts at half size, and a bad one fails probation on its own)
- Don't skip phases or add money early. The gates are the whole edge
- Learn three basics first: a stop order, R (risk per trade), and the bid-ask spread. Ask me anytime

# Part 2: growing the desk into a trading firm

The bottom line for part 2: the desk can grow into a firm of about 20 departments managing a league of 200 to 2,000 strategy bots, for roughly $80 a month in AI tokens, because the bots are plain code and only the managers think in words. More bots won't create an edge by themselves. Mostly they create more lucky winners, so this part spends as much effort catching luck as finding skill.

Three rules shape the whole firm:

- AI manages, code works. Thousands of bots run as cheap code. About a dozen AI roles read their scoreboards, write memos and vote. No bot ever calls an AI model.
- Control reports to you, not to the boss. Risk, Compliance, the Review Board and Internal Audit sit outside Marcus's chain, like at a real firm, so nobody grades their own homework.
- You stay the only one who trades. The firm finds, checks, votes and alerts. Every real order is yours, in Webull.

New in part 2: the department hierarchy, a bot league with breeding and retirement, classic "perfect setup" trades with a setup score, bots inspired by famous traders, weighted voting, a devil's advocate, an event calendar, a correlation checker, more asset classes, and the cost plan.

## The org chart: who reports to whom

The four benched agents from part 1 get jobs here: Nadia runs Risk, Priya runs Compliance, Maggie chairs the Review Board and Walter runs Internal Audit.

| Department                      | Job                                                                                      | AI or code            | Reports to                                    |
| ------------------------------- | ---------------------------------------------------------------------------------------- | --------------------- | --------------------------------------------- |
| Scouts and checkers             | The part 1 desk: finds and times trades                                                  | AI (Haiku, Sonnet)    | Marcus                                        |
| Devil's advocate (Ivan)         | Writes the strongest case against every trade before an alert goes out                   | AI                    | Marcus, can block on hard facts               |
| Asset desks                     | Stocks now; crypto, options, futures and commodities later, each with its own specialist | AI and code           | Marcus                                        |
| Execution                       | Fill quality and slippage, limit prices, order timing for your tickets                   | Code, weekly AI memo  | Marcus                                        |
| Treasury and capital allocation | Splits paper capital among bots and desks, sets each desk's risk budget                  | Code                  | Marcus, within Risk limits                    |
| Research and classic setups     | Turns ideas into testable rules, owns the setup library                                  | AI (Sonnet)           | Marcus, led by Theo                           |
| Legends lab                     | Builds bots from famous traders' published rules                                         | AI writes, code runs  | Theo                                          |
| Tournament office               | Runs the weekly league, breeding and promotions                                          | Code                  | Theo                                          |
| Film room (Coach)               | Reviews every trade and skipped idea each day                                            | AI                    | Theo                                          |
| HR                              | Hires new bots and agents, retires losers, keeps the roster diverse                      | Code, monthly AI memo | Theo, under rules you set                     |
| Data quality (the janitors)     | Cleans prices, splits, gaps and bad ticks; guards point-in-time data                     | Code                  | Marcus, operations                            |
| Event calendar (Cal)            | Earnings, Fed meetings, CPI and jobs reports, option expiry, half days                   | Code and Haiku        | Marcus, operations                            |
| IT tools scout                  | Hunts weekly for free data, tools and repos, tests them in a sandbox, proposes           | AI                    | Marcus, operations; you approve installs      |
| Security                        | Read-only keys, key rotation, two-factor, backups and a kill switch                      | Code and you          | Marcus, operations; checked by Internal Audit |
| Accounting                      | The ledger: profit after costs, token and data bills, tax records                        | Code, monthly AI memo | Marcus, operations                            |
| Investor relations              | Your weekly owner's letter in plain words                                                | AI                    | Marcus                                        |
| Risk (Nadia)                    | Risk Desk and correlation checker; can halt all trading                                  | Code plus one AI      | You                                           |
| Compliance (Priya)              | PDT and margin rules, wash sale flags, records, no look-ahead                            | Code plus one AI      | You                                           |
| Review Board (Maggie)           | Grades every department and agent monthly, A to D                                        | AI (Opus)             | You                                           |
| Internal Audit (Walter)         | Checks the Review Board, the vault seal and the trial count                              | AI (Opus) and code    | You                                           |

Most "departments" are a module of code plus a short memo on a schedule. That's what keeps the firm cheap.

## The bot league: thousands of cheap bots that compete

Each bot is a short recipe of settings, its genes: the setup it hunts, its filters (trend, volume, price, float), the entry trigger, stop, target, time window, holding period and asset. One shared engine runs every recipe, so 2,000 bots cost about what one strategy costs run 2,000 times on a computer, and zero AI tokens.

Every bot climbs the same ladder:

1. Rookie: replay only, on the training years.
2. Minor league: passes walk-forward tests after costs and the luck filter below.
3. Shadow paper: trades live paper prices with a small paper stake for at least 4 weeks.
4. Major league: a bigger paper stake, and a seat in the voting council.
5. Champion candidate: a forward record of its own (20+ graded shadow ideas), then probation at half size for 10 ideas, with a Telegram notice. Real money still needs your OK.

The league table updates every Sunday, in code. Each bot is scored on average R per trade after costs, with penalties for deep drawdowns, too many trades and too many rules. Then:

- Breeding: the top 10% have children. A child copies its parent and changes one gene, or mixes two parents.
- Retirement: the bottom 30% go to the graveyard, and a retired recipe can't come back for 3 months.
- Fresh blood: 20% of each new class are new ideas from Research, the legends lab and the IT scout, so the league doesn't inbreed.
- No clones: a child whose returns track its parent's closely (correlation above 0.8) counts as the same bot.

Treasury runs one internal paper fund of $100,000 in pretend money. Major-league bots get stakes in line with their forward record, with no bot above 10% and no family of related bots above 25%, and a stake halves after 2 losing weeks. Bot fills are simulated against live prices inside the system; only the firm's final picks go to the Alpaca paper account.

Start with 200 bots and grow toward 2,000 only after the luck checks behave. Past that, more bots mostly raise the bar for luck, so a million bots would cost more and find nothing extra.

## Starting with perfect setups: classic trades and a setup score

The first class of bots comes from tried and true setups, because they're easy to code, easy to check and widely watched. Being classic doesn't make a setup profitable after costs, so each one is tested like any other idea. I'd treat Fibonacci levels as unproven until our own tests say otherwise.

| Setup                                | The rule in plain words                                                               | Horizon            |
| ------------------------------------ | ------------------------------------------------------------------------------------- | ------------------ |
| Breakout over the 200-day average    | Closes above its 200-day moving average after being below it, on above-average volume | Swing to long      |
| Golden cross                         | The 50-day average crosses above the 200-day                                          | Long               |
| Pullback to the 20 or 50-day average | In an uptrend, dips to the average and bounces                                        | Swing              |
| Fibonacci retracement                | In an uptrend, pulls back to the 38.2%, 50% or 61.8% level and holds                  | Day, swing         |
| Opening range breakout               | Breaks the high of the first 15 to 30 minutes with volume                             | Day                |
| VWAP reclaim                         | Dips under VWAP, then closes back above it with volume                                | Day                |
| Bull flag                            | Strong move, a tight pause on falling volume, then a break of the pause's high        | Day, swing         |
| 52-week high breakout                | Breaks out of a multi-week range near a 52-week high                                  | Swing              |
| 2-day RSI pullback (Larry Connors)   | Above its 200-day average, the 2-day RSI drops very low, buy the dip                  | Swing, 2 to 5 days |
| Gap and go                           | Gaps up on news and holds above the premarket high                                    | Day                |

The setup score adds points when setups agree, but counts each kind of evidence only once, because three trend signals saying the same thing are one opinion:

- Trend (200-day, 50-day, golden cross): up to 2 points.
- Level (Fibonacci, prior high, VWAP, a moving-average touch): up to 2 points.
- Momentum and volume (relative volume, a breakout close): up to 2 points.
- Catalyst and calendar (fresh news, no earnings tonight): up to 1 point.
- Market mood (Hank says the market is in a good mood for longs): up to 1 point.

A perfect setup scores 6 or more out of 8, with at least one point each from trend, level and volume, and every alert shows its score. The lab checks whether high scores really earn more R; if 7s don't beat 4s, the weights change, using the training years only.

## Legends lab: bots inspired by famous traders

Each legend bot is built only from rules that person published, and it's labelled "inspired by", never presented as them or as their advice. Their style shapes only how the bot's reasoning is explained to you, never the decisions. During tests, tickers and dates are hidden from the AI parts, so a model can't simply remember what happened next.

| Inspired by        | Public source                                 | What the bot does                                                                                         | Horizon                              |
| ------------------ | --------------------------------------------- | --------------------------------------------------------------------------------------------------------- | ------------------------------------ |
| Ross Cameron       | His Warrior Trading videos and trade recaps   | Small-cap momentum: a gap up on news, high relative volume, low float, buy the first pullback, tight stop | Day                                  |
| The Turtle traders | Rules published by Curtis Faith               | Buy 20 or 55-day highs; stops and size set by volatility (ATR)                                            | Swing, trend; fits futures           |
| William O'Neil     | CAN SLIM and Investor's Business Daily        | Fast earnings growth plus a breakout from a base near highs, only in a rising market                      | Swing to position                    |
| Mark Minervini     | His trend template books                      | Stocks in strong uptrends whose price swings tighten before a breakout                                    | Swing                                |
| Jesse Livermore    | Reminiscences of a Stock Operator             | Buys at key pivot points and adds only to winners                                                         | Swing                                |
| Warren Buffett     | Berkshire Hathaway shareholder letters        | Quality businesses with high returns on capital and low debt, at a fair price, held for years             | Long                                 |
| Ray Dalio          | All Weather and Bridgewater's public writings | Spreads risk across stocks, bonds, gold and commodities by economic season                                | Long; also feeds Hank's mood reading |

Three honest notes:

- Buffett and Dalio aren't day traders. Their bots run the long-term sleeve, rebalanced monthly, which costs almost no tokens.
- Ross Cameron's results don't copy over. He publishes his own trades, but in 2022 the FTC sued Warrior Trading and him, saying most customer accounts lost money; it ended in a $3 million settlement without an admission. His style needs the full SIP feed (IEX misses many small caps), fast fills and strict discipline, and paper fills on small caps look better than real ones. His bot stays in replay and shadow paper until it proves itself.
- Famous rules are crowded. Expect the legends to be benchmarks the league has to beat, more than secret weapons.

## How the firm votes

Your idea of about 30 agents voting is a good one. The council keeps 30 seats, but each vote is weighted by track record, because one agent, one vote lets ten near-copies of one lucky bot outvote everyone.

- Seats: the top major-league bots by forward record, plus the scouts and the asset desk heads. HR refills the seats monthly from the league table.
- Weight: comes from shadow and paper results, never the backtest. It's average R times trades divided by (trades + 50), so a voter with 10 trades counts far less than one with 200, and a voter losing money gets no weight until it recovers.
- Families: bots whose returns move together (correlation above 0.7) share one seat's weight.
- Cap: no voter holds more than 10% of the total weight.
- To pass: at least 60% of the weighted vote says yes, at least 3 independent families agree, and the setup score is 5 or more.
- Vetoes, not votes: the Risk Desk, Compliance, the event calendar and Ivan (on a hard fact) can each block a trade. A veto can't be outvoted.
- Learning: every vote is stored with the trade's result, and weights update each week. A voter that says yes to everything loses weight, because its yes tells you nothing.

The AI agents talk in writing, one round only: each writes a three-line memo, Ivan answers, Marcus decides. Long debates cost tokens without adding much.

## Three new checks before an alert reaches you

- Devil's advocate (Ivan's new job): before any alert, Ivan writes the strongest case against it in two lines. If the case rests on a hard fact, like earnings tonight, a price under the 200-day average, a trading halt or a spread that's too wide, the trade is blocked. If it's opinion, it rides along in the alert as "Case against", so you see both sides.
- Event calendar (Cal): a calendar of earnings dates, Fed meetings, CPI and jobs reports, option expiration, index rebalances and half days, with a short summary each morning. No day trade in a stock that reports within one trading day. No new entries from 15 minutes before to 30 minutes after a Fed statement, which lands at noon MT. Half size in the first hour on CPI and jobs report days.
- Correlation checker (inside the Risk Desk): before a new trade, code compares it with open positions by sector, by 60-day price correlation and by shared drivers, like a chip stock and a tech ETF, or bitcoin and crypto miners. Anything correlated above 0.7 counts as the same bet: at most 2 positions per bet, and their combined risk stays within 1% of the account.

With these, the phone alert from part 1 gains four lines:

```text
BUY XYZ  $41.80 to $42.10  (day trade)
Stop $41.30   Targets $42.90 / $43.70   Out by 1:45 PM MT
Size 62 shares = $50 risk (0.5%)
Setup score 7/8: above 200-day, held 61.8% Fib, volume 2.4x
Vote 71% yes, 5 of 6 families agree
Case against: sector weak this week (opinion, not a block)
Calendar: no earnings for 3 weeks; Fed statement tomorrow
Correlation: no overlap with open trades
```

## Stocks first, then crypto, options, futures and commodities

| Order | Asset                      | Why this order                                                          | What it needs                                                                                                                                                    |
| ----- | -------------------------- | ----------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1     | US stocks and ETFs         | The data, the paper account and your Webull experience are already here | Alpaca paper and the SIP feed from part 1                                                                                                                        |
| 2     | Crypto                     | Alpaca already trades crypto, and it trades around the clock            | Its own desk and rules: weekend gaps, wider spreads, a separate loss limit, smaller size                                                                         |
| 3     | Options, defined risk only | Puts and spreads let a view carry a capped loss                         | An options specialist; Alpaca supports options                                                                                                                   |
| 4     | Futures and commodities    | Trend bots like the Turtles fit best here                               | Alpaca lists futures as roadmap only, so this desk runs on replay data until a futures broker is picked; Webull's MCP server does list futures and crypto prices |

Each desk gets its own specialist agent, its own bots and its own risk budget from Treasury, and starts in replay and shadow paper just as stocks did. Short, mid and long term run as three sleeves across the desks: day trades (the part 1 desk), swings of 1 to 10 days (Jess and the setup bots), and long-term holds (the Buffett and Dalio style bots, rebalanced monthly).

## A/B tests that keep recycling

- Every child is an A/B test. It differs from its parent in exactly one gene, on the same history and costs.
- Two tracks must agree. Each Sunday, a change has to win on replay history and on the week's live paper data.
- Winners get retested. Every month on fresh weeks, because edges fade. A champion that trails its challenger 4 weeks running loses its seat.
- Losers wait. A losing change goes to the graveyard for 3 months, so the league doesn't keep retrying a bad idea.
- Every test is counted. All of them go in the trial ledger, which feeds the luck filter below.

## What it costs, and the most efficient setup

Prices are Anthropic's current list per million tokens: Claude Haiku 5.5 $0.10 in and $0.50 out, Sonnet 5.5 $2 and $10, Opus 5.5 $4 and $20. Overnight work goes through batch processing at half price. The call counts below are my estimates.

| Job                                    | Model             | Calls                     | Cost                |
| -------------------------------------- | ----------------- | ------------------------- | ------------------- |
| Scouts, event calendar, data checks    | Haiku 5.5         | About 400 a trading day   | About $0.24 a day   |
| Sam, Ivan, Marcus, vote summaries      | Sonnet 5.5        | About 40 a trading day    | About $1.80 a day   |
| Department memos, overnight            | Sonnet 5.5, batch | 15 a night                | About $0.83 a night |
| Film room review                       | Sonnet 5.5, batch | 1 a day                   | About $0.14 a day   |
| Sunday review, HR moves, league report | Opus 5.5          | 4 a week                  | About $3.20 a week  |
| Monthly board meeting and audit        | Opus 5.5          | 2 a month                 | About $3.20 a month |
| 200 to 2,000 bots                      | None, plain code  | Thousands of trades a day | $0                  |

That's about $80 a month: about $63 over 21 trading days, $14 for the weekly reviews and $3 for the monthly ones. Plan for $50 to $150, since real call counts will differ. For comparison, if each of 2,000 bots asked Sonnet for one decision a day, at 5,000 tokens in and 500 out, that alone would be about $30 a day, and asking every 5 minutes would be about $2,300 a day. That's why bots stay code.

Other costs: the SIP data feed at $99 a month from part 1, the historical data from part 1, a Webull market data subscription if you use Webull's MCP server (its price I haven't checked), and a home PC or small cloud server for the bots.

Eight rules keep the firm lean:

1. Bots never call an AI model.
2. AI reads summaries like league tables and one-page dashboards, never raw minute data.
3. Departments meet on a schedule, not around the clock.
4. Use the cheapest model that does the job: Haiku for scouting, Sonnet for judgment, Opus only for weekly and monthly grading.
5. Batch the overnight work and cache the standing instructions.
6. Accounting gives each department a token budget. A department graded D loses budget; an A can earn more.
7. Set a hard monthly spend limit on the API account, so a bug can't run up a bill.
8. Connect Webull's MCP server with only its account and market data toolsets turned on, so the firm sees your quotes and positions but has no trading tools. It needs a Webull developer app key and starts in Webull's test environment by default.

## The catch with thousands of bots: luck that looks like skill

With 2,000 bots, dozens will look brilliant by pure chance, and the more you test, the higher the bar for luck has to be. A November 2026 study of AI-run strategy searches found that once an honest bar was applied, 36 of 37 runs ended with nothing that qualified, and no group of runs found an edge that held up out of sample. It also found that 100 tested strategies behaved like only 6 to 8 truly different ones. That's one study on daily data, but it's the right warning.

- Trial ledger: every bot and variant ever tested is counted, retired ones included, and the luck filter (the deflated Sharpe ratio) uses the full count.
- Count families, not bots: related bots are grouped by correlation, and the filter also checks how many truly different families were tried.
- A bar that can't drop: padding a league with near-copies can trick some luck filters into lowering their bar, so the firm's bar only ever rises, as the study above recommends.
- The sealed vault: the last 2 years stay locked. At most 5 finalists a quarter get one look each, and Internal Audit logs every look.
- Forward paper is the final judge: nothing reaches your alerts on a backtest alone. It needs at least 4 weeks and 100 trades of shadow paper.
- Simpler wins ties: in any close call, the bot with fewer rules wins.
- Expect most of the league to fail. That's the system working, not breaking.

## Building the firm, step by step

The firm starts once part 1's replay works, and real money stays exactly where part 1 put it: small, only after the gates, and placed by you.

1. F1, data and league: data quality, the trial ledger, the shared bot engine and 200 bots from the classic setups, replay only.
2. F2, new checks: the setup score, the event calendar, the correlation checker and Ivan's devil's advocate rules.
3. F3, people: the Tournament office, HR, Treasury's paper fund and weighted voting, still paper only.
4. F4, departments: the department memos, Review Board grades, Internal Audit and the legends lab.
5. F5, crypto desk: replay, then shadow paper.
6. F6, options, futures and commodities: only after stocks and crypto have 3 months of honest forward results.

Add these to the Claude Code build prompt:

- Bot recipes as config files run by one engine, with no AI calls inside any bot.
- A trial ledger that counts every test, and a deflated Sharpe filter that uses both the test count and the family count, with a bar that only rises.
- The weekly league: one-gene breeding, retirement, the 3-month graveyard, and the paper fund with its 10% and 25% caps.
- Weighted voting with family grouping, the 10% weight cap, and vetoes for Risk, Compliance, the calendar and Ivan.
- The setup score, the event calendar, and the correlation check inside the Risk Desk.
- A token budget per department and a monthly spend cap.
- Webull's MCP server set to account and market data toolsets only.

This is research and education, not financial advice.
