# How the desk gets better on its own

This page covers how the desk improves itself and where that improvement comes from. The short version:
the code does the learning and the AI writes about it. A model that "reflects" on its own trades
without fresh data to check against tends to tell a convincing story about noise.

## Feature freeze

From 2026-12-17 the desk is in a feature freeze: fixes only, until the
morning scan has run on time on 20 trading days (`freeze` in
`config/desk.json`). The overseer proposes fixes only while it is on, and the
nightly swarm pauses. Rules you send are still tested, up to 8 per 30 days.

## The loop

1. **Specialists.** Each recipe is one specialist: one setup, one side, one hold length (a day trade, or
   2, 3 or 5 sessions). Every recipe runs on every scan, so each one builds a forward paper record.
2. **Challengers underneath.** Each week the league breeds variants of each champion, changing one
   setting at a time. They're tested the same way as the champion:
   - a six-month hold-out the variant never trained on;
   - 50 Monte Carlo reshuffles of the price history;
   - its forward paper record.

   A challenger replaces the champion only if it wins on all three. Its forward record has to be its
   own: 20 or more graded shadow ideas, an average no worse than the champion's, and a cautious floor
   above zero. The league is the only thing that promotes, and every new champion starts on probation
   (half size for 10 ideas), with a note on Telegram. Weak challengers are retired. This
   is the A/B test, and the trial ledger counts every variant ever tried, so the deflated Sharpe ratio
   can discount the edge that shows up by luck when you try many things.

3. **A vote on every alert.** Each alert shows how many other specialists flagged the same stock that
   morning, and how many flagged the other side. It's free, and it's information, not a rule, until
   the record shows that agreement predicts better trades.
4. **Bench, Doctor, School, probation.**
   - A champion whose latest 20 or more ideas, read in whole days over at least 5, average below zero is
     benched, so it stops sending alerts. So is one that falls 8R below its best. It comes back once
     neither is true.
   - The Doctor replays its recent trades with one change at a time.
   - The School breeds the best change as a challenger, which has to win on 20 or more new forward
     ideas.
   - Anything that comes back, and every new champion, runs at half size for 10 ideas or more, over at least 5 days.
5. **The learning log.** Every call in steps 2 and 4 is kept as one dated line, and each Saturday a short
   WHAT THE DESK LEARNED message says what changed that week and what the loop is waiting on next.
6. **The Chief.** It checks that every run happened, keeps the record and reports the desk's health.
   Its weekly AI memo says what changed and what needs you.
7. **The AI specialists.** Six agents each own a book (day longs, day shorts, 2-day, 3-day,
   week-long, moonshots). They debate each batch of alerts and vote, with Ivan arguing the case
   against. Their votes are scored against how the ideas did, and the score goes back into their next
   debate, which is self-critique with a real signal to check against. They never change a recipe or a
   rule. The code promotes and benches, and a person merges every change.

## Does the School make sense?

Yes, with one caveat that is built into it. The Doctor's diagnosis is in-sample: it searches the same
trades that went wrong, so it will always find a change that would have helped. On its own that is
curve-fitting. The School exists to turn that guess into a test on data the change has never seen, and
probation limits the damage while the test runs. Without the School, the Doctor would be dangerous.
Together they're a small, honest version of what quantitative funds do: hypothesis, out-of-sample
test, small size, then scale.

What would make it weak is having too few trades. With a 20-trade minimum, a lucky streak can still
pass. That's why the deflated Sharpe ratio and the 50-trade money gate sit above everything.

## Should the agents critique themselves?

The research on LLM agents is mixed:

- Reflection (an agent reviewing its own past attempts) helps when there is a reliable signal to check
  against, such as tests that pass or fail.
- Debate between agents (bull against bear, as in the upstream TradingAgents framework this repository
  is forked from) improves the reasoning a reader sees. But in trading the grade comes days later and
  is mostly noise trade by trade.

So the desk splits the job:

- **The code critiques with numbers:** the self-review, the league, the Doctor and probation.
- **The AI critiques with words:** Ivan's case against each alert, the Coach on your taps, and the
  Chief's memo. The AI never gets to promote its own idea.

## Time of year

Each backtest now prints results by quarter of the calendar year next to the split by market mood
(SPY above or below its 200-day average). Calendar effects such as January, "sell in May" or the
December run-up are well documented but weak and unstable. Market mood is the stronger switch and the
desk already uses it: no longs while SPY is below its 200-day average. A season-specific recipe should
only be added when a quarter's split holds up over at least three years and survives the deflated
Sharpe check. Until then the split is something to look at, not a rule.

## Hold length

The day-trade champions now have swing siblings:

- breakout longs held for 2, 3 and 5 sessions;
- a breakdown short held for 3 sessions.

Each uses a wider stop (1.5 ATR) and targets at 2R and 4R. They're graded side by side, gaps through
the stop overnight included. Each Saturday the desk sends a board of forward results by hold length.
Swing holds don't send alerts yet: a multi-day ticket also needs overnight risk limits in the Risk Desk.
That's the next step once a hold length shows a real edge on 30 or more trades.

## Forward tests

The research found a few filters that looked good on old data (trend and relative strength against SPY).
Old data is where luck is easiest to mistake for an edge, so each filter is written down with the day it
starts counting and checked only on the desk's own new graded ideas: the ideas it keeps against the ones
it would drop, month by month, with the same kind of minimums and t as the same-days test. A volume filter
the research found useless runs beside them as a check that the test doesn't find noise. Nothing is
switched on by it; a filter that proves itself becomes a change for the owner to approve.

Two QQQ rules from outside the desk (an opening breakout and a daily dip rule) are followed the same way,
on new prices only, in their own block of the weekly report. They send no alerts and change nothing.

## What would make it better next

- More trades: the gate and every test get stronger with sample size.
- Alerts for a hold length that has proved itself, with overnight exposure caps.
- Letting the panel vote change position size once the record shows agreement predicts results.
- Weighting the season or mood splits into the league only after they survive the same tests as genes.
