# The desk

Part 1 of [blueprint.md](../blueprint.md): a research desk that sends day trade alerts with an entry, a
stop and targets, keeps a paper journal of every idea, and grades itself.

**Who does what:** AI decides, code enforces, the bridge executes within locks. The desk itself still
never places orders. The bridge is a separate program under [desk/broker](broker/README.md): it places
the desk's tickets on an Interactive Brokers paper account, with the stop and targets held at the broker,
under hard limits no AI can change. Any other real order you place yourself, in Webull. No AI model ever
gets a broker call. (Decision of 2026-12-16, in `desk/changelog`.)

Built so far: **step 0** (the foundation) and **step 1** (Rico v0, the morning scanner). Each later step
adds one agent; see [the build plan](#build-plan).

## Run it

Needs Node.js 22.13 or newer (it runs the TypeScript directly and uses Node's built-in SQLite) and a
Tauric API key for daily prices.

```bash
export TAURIC_API_KEY=...
npm run desk -- scan        # each morning, before the open
npm run desk -- journal     # the paper journal and scoreboard
npm run desk -- status      # the paper account and today's limits
npm run desk -- recipes     # the playbooks and their records
npm run desk -- backtest    # replay the recipes over 3 years
npm run desk -- kill        # kill switch: no alerts until "resume"
```

Behind an HTTPS proxy, Node needs `NODE_USE_ENV_PROXY=1`.

## What a morning scan does

1. **Grades** every logged idea whose session has finished: alerts, ideas the Risk Desk turned down,
   and challengers' shadow ideas.
2. **Rico** runs each recipe over the finished daily bars of every symbol it scans (the watch list, or
   every liquid US stock; see "Scanning the whole market" below) and proposes plans for the next
   session, strongest first.
3. The **Risk Desk** rules on each one: it sizes the trade and vetoes anything that breaks a limit.
4. Approved ideas from **champion** recipes become alerts. They print, and they are saved to
   `desk/data/alerts/<date>.md`. Challengers' ideas are logged in shadow and never alerted.

Every idea is logged in `desk/data/desk.db` whatever happens to it, so the film room can later grade
what the filters passed on. Running the scan twice for one session logs nothing twice.

```text
DAY TRADE (paper) from Rico
BUY AAPL between $359.91 and $360.73
STOP: sell everything if it trades at $351.68
TARGET: sell half at $378.83, the rest at $387.88
OUT BY: 1:45 PM MT no matter what
SIZE: 5 shares = $45.25 at risk (0.5% of $10,000)
CONFIDENCE: Unproven. 0 graded calls so far; backtest -0.07R a trade over 638 trades, 2023-11-30 to 2026-11-27
WHY: close 358.54 above its 20-day (349.04) and 50-day (343.27) averages, near its 20-day high 360.83; ATR 8.23
NOT YET CHECKED: Sam (entry timing), Ivan (case against), Hank (market mood), Dex (in play)
For the session after Fri, Nov 27. If it opens past $360.73, this alert has expired. Paper only: the desk places no order. If the IBKR bridge is running, it places this plan on an IBKR paper account.
```

**Confidence** comes only from the setup's forward record: alerts that were graded after they traded.
A setup earns a letter grade after 20 graded calls (A from +0.3R a trade, B from +0.1R, C above −0.1R,
D below). Until then it says _Unproven_. The backtest line is shown beside it, never instead of it.

**Not yet checked** names the blueprint's checks that do not exist yet. It shrinks as agents join.

## The Risk Desk

Plain code in `src/risk/riskDesk.ts`, with the limits from the blueprint in `config/desk.json`:

| Rule                                                         | Setting                                                                                                                                                                                                                                                                       |
| ------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Risk per trade, sized from the worst fill in the entry range | 0.5% of the paper account                                                                                                                                                                                                                                                     |
| Most in one stock (no margin)                                | 25% of the account                                                                                                                                                                                                                                                            |
| Cash (no margin)                                             | a trade gets only the cash that open positions and today's alerts leave                                                                                                                                                                                                       |
| Positions held overnight in the stock account                | 2; a multi-day idea waits until one exits. None can be alerted yet: champions are day trades only                                                                                                                                                                             |
| Alerts a day                                                 | 5 in all, morning plans strongest first; one more for a high-conviction setup (below). Intraday ideas (pre-market and in-session) share the 5 and may use at most 2 of them (`intraday.maxAlertsPerDay`, never above the 5), so the pre-market run never spends the morning's |
| Day trades open at once                                      | 2: a day trade alerted today (morning plan or intraday idea) counts until it hits its stop or both targets, or the day ends (moonshots have their own budget). Before the open, intraday ideas leave 1 place to the morning plans                                             |
| Stop for the day / the week                                  | 1.5% / 3% of the account: watch-only until the next period                                                                                                                                                                                                                    |
| Losing trades a day                                          | 2, then watch-only                                                                                                                                                                                                                                                            |
| Drawdown halt                                                | 8% below the account's high: watch-only until `resume --halt`, run by hand on your own desk after a review. The GitHub desk can't clear it yet (see "Phone alerts")                                                                                                           |
| Smallest stock                                               | $5 and 1,000,000 shares a day on average                                                                                                                                                                                                                                      |
| Target 1                                                     | at least 2x the stop distance, and 2x the round-trip cost                                                                                                                                                                                                                     |
| One entry per stock per day, no re-entry after a stop-out    | always                                                                                                                                                                                                                                                                        |
| Cooldown after a stop-out                                    | the stock sits out the next 3 sessions                                                                                                                                                                                                                                        |
| Earnings                                                     | no new idea in a stock reporting around the session (below)                                                                                                                                                                                                                   |
| Losing streak                                                | 4 losing alerts in a row: no new alerts the next session                                                                                                                                                                                                                      |
| Linked trades (`src/risk/linked.ts`)                         | none on the same side as an open trade it moves with (today's alerts count as open): daily returns correlated 0.8+ over 60 sessions, or 0.6+ in the same sector; for morning, intraday and moonshot ideas, among each day's crypto or futures ideas, and in the backtest      |
| Kill switch                                                  | `npm run desk -- kill`                                                                                                                                                                                                                                                        |

**What would flip a no.** Under each idea turned down, the morning's alert file and run output list, for
each check that said no, the one change that would have made it say yes: a target that would pass, a
stop close enough for one share, the session a cooldown ends, a day trade instead of a hold when the
overnight limit is full, or where SPY would have to close for the trend dial. It is a learning aid only:
nothing is resized, re-levelled or sent because of it.

Two more checks sit beside the Risk Desk:

- **The trend dial (Hank)**, `src/risk/regime.ts`: SPY against its 200-day average (`regime` in
  `config/desk.json`) tilts the desk, with a 2% buffer so it doesn't flip-flop: it turns down only when
  SPY closes 2% under the average, and back up only 2% over it. In an uptrend longs get the day's alerts
  first. In a downtrend the desk leans into the downside instead of sitting out: shorts go first, and
  longs are cut to one a day at half size (a second is Hank's veto). The strongest setups on the trend's
  side (3R or more) show an options idea, a put below the trend or a call above it, marked UNPROVEN: it is
  never graded, sized or counted toward the money gate until there is options data to test it. Every alert
  also shows the stock's likely 5, 20 and 60-day range (where it closed in 80% of its past year's moves,
  `src/engine/range.ts`), how often that range held when drawn before (only once it was checked 8 times
  or more: a year of prices allows that for the 5 and 20-day ranges, not the 60-day), and flags a target 1 beyond even
  the 5-day range as a stretch. It is a sanity check, never a veto. Shorts are paper traded and
  backtested now. The backtest and walk-forward replay the same dial. A three-step dial (up, caution,
  down: caution while SPY is on the wrong side of its average but the two-step dial hasn't turned yet,
  with longs sized down and neither side first) is in the lab only. `npm run desk -- dial-test` replays
  both on the same stocks and dates; the three-step dial goes live only if it makes more in total and
  falls no further, over at least 30 trades. Each alert says
  where SPY stands.
- **The case against (Ivan)**, `src/agents/ivan.ts`: with `ANTHROPIC_API_KEY` set, each alert is
  first shown to Claude (`caseAgainst.model`, default `claude-opus-5-5`) with its levels and the last
  15 daily bars, and asked for the strongest reason not to take it. The answer (nothing material,
  caution, or would pass) goes on the alert as `CASE AGAINST (Ivan, advisory)` and in the ledger.
  It is advisory: it never stops an alert. Without the key, or if the call fails, the alert goes out
  as before. If his answer comes back cut off or garbled, the alert says "no verdict this time" and
  the ledger keeps the gap. It is never read as a verdict. About one short call per alert, at most
  three a day.

The cooldown and the losing-streak pause (`protections` in `config/desk.json`, code in
`src/risk/protections.ts`) are borrowed from freqtrade's protections. They count stock alerts only,
graded worst case; a no-fill is neither a win nor a loss. The backtest and walk-forward replay them.
The high-conviction extra never gets past them.

**The earnings blackout** (`src/data/earnings.ts`). A report can gap a stock straight through its
stop, so a stock gets no new idea for a session when it reports before that session's open or after
the close the plan was made on (or at an unknown time on either day). The calendar is Alpha Vantage's
free one, read once a New York day with the `ALPHAVANTAGE_API_KEY` secret, well inside the free key's
25 calls a day; the guard allows only that one read. Without the key, or if the calendar can't be
read for 4 days, the desk keeps running without the check and the dashboard says so. Backtests don't
replay it: there is no free history of past report dates.

To turn it on (about 2 minutes, on your phone):

1. Open alphavantage.co/support/#api-key, fill in the short form and tap **GET FREE API KEY**. Copy
   the key it shows. Keep it to yourself: don't paste it in a chat, an issue or a file.
2. On GitHub, open your copy of this repository, then **Settings**, **Secrets and variables**,
   **Actions**, **New repository secret**.
3. Name: `ALPHAVANTAGE_API_KEY`. Secret: paste the key. Tap **Add secret**.

The next scan picks it up; the dashboard line changes from "off" to "on".

**Ivan's calls, scored.** The dashboard groups graded alerts by Ivan's verdict and shows the average
R for each, counts only. If "would skip it" does no worse than "nothing material", read his warnings
as noise.

A veto cannot be outvoted. Note: the blueprint's example alert (62 shares of a $42 stock on $10,000)
is over its own 25% cap, so the Risk Desk sizes that trade at 59 shares.

**The high-conviction extra.** Once the day's 5 alerts are spent, one more may go out that New York
day, labeled HIGH-CONVICTION EXTRA, only if all of these hold:

- its champion recipe has at least 20 graded alerts averaging +0.3R or better, worst case (grade A);
- target 1 is at least 3 times the risk;
- the market mood agrees, and every other Risk Desk rule passes;
- Ivan's case against finds nothing (verdict ok). With Ivan off, there is no extra.
  Ivan is asked about at most 3 such ideas a session, since each is a paid call.

The bar uses forward results only, never a backtest, so no recipe can meet it until it has a real
record.

## Grading

Alerts, the backtest and every later replay are graded by one function, `src/engine/grade.ts`, on
daily bars:

- The entry is a stop order at the near end of the range; a stock that opens past the far end has
  **expired** and is not traded.
- Half exits at target 1, the rest at target 2; what is left goes at the stop or at the close (which
  stands in for the out-by time; a daily bar cannot see 1:45 PM).
- A daily bar does not show whether the high or the low came first, so each idea is graded twice: the
  **worst case** (stop first) counts, and the **best case** is shown beside it.
- An idea spotted during the session (intraday) is graded only on the **minute bars after its alert**,
  in their true order; the day's bar would count moves from before the idea existed. Without minute
  bars it waits.
- Paper tickets are played out on **minute bars** instead when the Alpaca keys are set (see below):
  `src/engine/gradeMinutes.ts` walks the session from the 9:30 ET open to the out-by time, so the
  order of stop and target is known except inside a single minute, where the stop still goes first.
- R is measured against the planned risk, from the far end of the entry range to the stop.
  Slippage is 0.05% a side. Commission is IBKR Pro's minimum, $0.35 an order (`costs.commissionMinPerOrder`):
  a ticket is up to two brackets, one per half, each an order in and one out, so a filled trade pays up to
  $1.40. Paper grading, the lab and backtests all charge it; `desk backtest` prints what costs take from a
  filled trade in R. Crypto pays none.
- Shorts switched off (`shorts.enabled` false) are kept off the phone and out of tickets only: the lab,
  backtests, the league and the council's shadow record test and grade shorts as if they were on.

## Order tickets and the paper engine

The groundwork for automation later, paper only:

- **Tickets** (`src/exec/ticket.ts`). Each alert files a broker-neutral order ticket in the ledger
  (`tickets` table): symbol, buy or sell short, quantity, entry at the open inside the range, stop,
  half at each target, and the time limit (the session after the plan, flat by the out-by time). The
  alert carries it as its `PAPER TICKET:` line, and `npm run desk -- tickets` lists them all.
- **Position size** is set in `config/desk.json` under `execution`: `"sizing": "risk"` (the Risk
  Desk's size, the default), `"shares"` with `"shares": 50`, or `"dollars"` with `"dollars": 2500`.
  A fixed size can be smaller than the Risk Desk's, never larger.
- **The paper engine** (`src/exec/paper.ts`, `src/exec/engine.ts`) plays each working ticket against
  its session's real minute bars (Alpaca keys set) or its daily bar (worst case first), with the
  grader's rules and costs, and records the fill, exit, R, P&L and which bars it used. It runs at every `scan` and `review`. A ticket whose session starts after
  the kill switch went on is cancelled.
- **The money gate** is scored from those tickets: `execution.gateTrades` filled paper trades (50),
  a positive average R after costs, a drawdown under the Risk Desk's halt (8%), and a return above
  SPY's over the same days (from the close before the first ticket's session to the last trade). `status`, `tickets`
  and the dashboard show where it stands. Passing it changes nothing by itself; real money stays a
  person's decision, placed by hand.
- **Your own fills.** After you tap Paper trade it, the bot asks you to reply with your own fill, and
  your exit once you're out (`101.25`, or `101.25 104.10`). They're kept in the ledger's `my_fills`
  table and shown beside the paper engine's in `npm run desk -- tickets`, never on the dashboard.
- **Adapters** (`src/exec/adapter.ts`). `ExecutionAdapter` is the one place a venue would plug in:
  `accept`, `settle` and `cancel` a ticket. The paper adapter is the only one. The desk refuses any
  adapter that is not paper (`requirePaper`), and `test/guard.test.ts` (part of `npm run test:desk`)
  fails if another adapter appears. GitHub's build does not run the desk tests yet. No broker code, endpoints or keys are in this repository.

## Recipes: built to grow into the firm

Each strategy is a JSON file in `recipes/`: an agent, a status and its **genes**. A recipe's id is its
name plus a hash of its genes, so changing any setting makes a new recipe, and every backtest is
written to the **trial ledger**. These are the pieces part 2 builds on: the bot league breeds recipes,
the trial ledger feeds the luck filter, and proposals and verdicts become the council's tickets and
votes.

| Recipe                     | Status                    | 3-year backtest (to 2026-11-27)                   |
| -------------------------- | ------------------------- | ------------------------------------------------- |
| `rico-breakout-long`       | champion                  | −0.07R a trade over 638 trades (best case −0.04R) |
| `rico-breakdown-short`     | champion                  | −0.07R over 177 trades (best case −0.02R)         |
| `rico-breakout-long-tight` | challenger (stop 0.5 ATR) | −0.29R over 638 trades (best case −0.03R)         |
| `rico-open-atr-long`       | challenger (at the open)  | not yet run: run `npm run desk -- backtest`       |
| `rico-open-atr-short`      | challenger (at the open)  | not yet run                                       |

**None of these has an edge.** They are placeholders that let the plumbing run while the lab looks for
something better. The champions use a 1 ATR stop because the tighter stop did worse in this backtest;
picking settings from the same history they are tested on is how backtests flatter, so treat it as a
starting point, not a finding. One more lesson from the run: with stops sized in daily ATRs, a 2R
target is more than two normal days' moves away, so day trades almost never reach it (1 in 638). Real
day-trade setups need intraday levels and minute bars, which is step 4.

**Walk-forward and the random baseline.** `npm run desk -- walkforward` (options `--train 12`,
`--test 3`, `--runs 200`, `--years 3`) picks the best recipe on each 12-month window and grades it
only on the 3 months after, rolling forward, so every graded trade is one the pick never saw. It then
plays the same days, sides and stop/target geometry on random stocks from the watch list, 200 times,
and reports how often chance did as well. A setup earns attention only when the out-of-sample average
is positive and random entries rarely match it. Each run goes in the trial ledger.

**The briefing routine's rule, graded here.** The two `rico-open-atr-*` challengers use the rule from the
Claude pre-market briefing: enter at the open, stop 1 ATR from the open, target 2 ATR from the open
(gene `"anchor": "open"`). Their levels are drawn from the close and move with the next open when graded,
so they never miss or expire. They run in shadow beside the champions, in the same ledger, so this repo's
ledger is the one record the 50-idea gate counts. An open-anchored recipe can't be a champion yet: an
alert quotes a price range, and the loader refuses `"anchor": "open"` on a champion.

## The paper-only guard

The desk cannot place an order:

- Every network request goes through `src/core/guard.ts`: `dataFetch` allows only `GET` requests to
  market data hosts (`api.tauric.ai`, `data.alpaca.markets`); `alertFetch` allows only the bot calls
  phone alerts need on `api.telegram.org` (`getMe`, `getUpdates`, `sendMessage`, `sendPhoto`,
  `answerCallbackQuery`, `editMessageReplyMarkup`; only `sendPhoto` and `sendMessage` may `POST`, to
  upload the chart card and to keep long texts out of the URL); and `aiFetch`, handed to the Anthropic SDK, allows only a `POST` to
  `api.anthropic.com/v1/messages` for the case against. The research scout reads only GitHub's and
  arXiv's search endpoints (`scoutFetch`), and the moonshot scout only ApeWisdom's mention lists and
  FINRA's short-interest files (`moonshotFetch`), with `GET`. The all-stocks scan reads one file,
  Nasdaq Trader's symbol directory (`universeFetch`, `GET`). No broker trading host is on any list.
- Order tickets go only to the paper adapter; see above.
- `test/guard.test.ts` (part of `npm run test:desk`; GitHub runs it on every pull request) fails if any
  desk code calls `fetch` directly or mentions an order endpoint, Alpaca's trading API or Webull, or if
  any execution adapter other than paper exists.

## Phone alerts (Telegram)

1. Make a bot with @BotFather and put its token in `.env` as `TELEGRAM_BOT_TOKEN`.
2. Open Telegram and send your bot any message, like "hi".
3. Run `npm run desk -- telegram chat-id` and copy the `TELEGRAM_CHAT_ID=` line it prints into `.env`.
4. Run `npm run desk -- telegram test` to get a test alert on your phone.

After that, `scan` sends each morning alert to Telegram as well as printing it, with three buttons. A
failed send is reported and never stops the scan.

| Button         | What it does                                                                                      |
| -------------- | ------------------------------------------------------------------------------------------------- |
| Paper trade it | Logs that you paper traded the alert. Your tap places no order                                    |
| Pass           | Logs that you passed, then asks why; reply with a few words ("in a meeting"), kept with the alert |
|                | (Paper trade it also asks for your own fill by reply; see "Your own fills" above)                 |
| Kill switch    | Turns the kill switch on: no new trade ideas until you send `/resume` and tap Yes                 |

Each alert arrives as a chart card: the last 60 daily candles with the entry range in blue, the stop
in red and both targets in green, plus the ticker, direction, desk member, hold window and the day
the alert is valid. The alert text is the caption and the buttons sit under it. If a card can't be
drawn, the alert goes as text. Cards are drawn with resvg and the bundled Inter font
(`assets/fonts`, SIL Open Font License).

Typing `/kill` to the bot does the same as the Kill switch button. To turn it off, send `/resume`: the
bot asks first, and the switch goes off when you tap Yes (at the desk's next run). You can also pick
`resume` in the Run workflow menu on GitHub. It reads your waiting taps first, so a Kill you tapped just
before is never undone by the next run. A desk you run on your own machine (its own local ledger) takes
`npm run desk -- resume`.

None of these clears the drawdown halt. On a desk you run yourself, only `npm run desk -- resume --halt`,
after a review, clears it. The GitHub desk has no way to clear it yet. Its ledger lives only in GitHub's
encrypted cache, so a command on your own machine changes your local ledger, never the GitHub one.
Clearing the halt is not the end of it either. While the paper account is still 8% or more below its
high, the desk stays watch-only, and watch-only means no new paper trades. So the account can't climb
back by itself: in practice a halt ends the paper run until you decide what comes next.

Every kill, resume and halt is kept in the ledger's safety log, with the time and where it came from
(phone, menu, cli or the desk itself). `status` prints the latest five.

Only taps and replies from `TELEGRAM_CHAT_ID` count; anyone else's are ignored. The alert's buttons change to show your choice,
and `journal` shows each alert's tap and your taps in all. Tapping the same button twice answers
"Already logged" and logs nothing twice.

While the kill switch is on (or the desk is halted after a drawdown), no new ideas go to your phone: no
alerts held for the morning list, no re-sends of alerts that failed to go, no watch-list pings, no
opening check. Exit cues for paper trades you already took, and the evening results, still come, so an
open trade is never left without its exit. A second Kill switch tap answers "Already logged".
Alerts that were held when it went on are dropped for good, so they never arrive after you resume.
The morning list also drops a held alert once it is too late to enter (30 minutes before its out-by
time), and says how many it dropped.

Every message that fails to reach your phone is counted. The run prints one "sent ok" or "failed" line
per message and ends red (a failing exit code) after the ledger is saved, so a silent phone shows up as
a red run. On GitHub, `scan`, `intraday` and `review` fail at once if `TELEGRAM_BOT_TOKEN` or
`TELEGRAM_CHAT_ID` is missing. Telegram blips are tried again up to 3 times; a message too long for one
Telegram message goes in parts.

Keep `npm run desk -- telegram listen` running on the desk's server so taps are logged as you make
them. If it isn't running, the next `scan` picks up waiting taps first, so a kill switch tapped in the
meantime still stops that scan's alerts. Telegram keeps waiting taps for about a day.

On GitHub, the **Tap answers** workflow (`.github/workflows/taps.yml`) stops the phone's spinner
within seconds while one of its shifts is running; outside them a tap waits for the desk's next run.
Weekdays from 12:03 to about 22:30 UTC, in two shifts, it looks at Telegram every 2
seconds and answers each new tap from your chat ("Got it. The desk logs your paper trade at its next
run"). It only peeks: it never marks a tap read and never opens the ledger, so the desk's next run
logs the tap, changes the buttons and asks why after a pass, as before. It runs on its own machine and
in its own queue, so scans are never held up; if the desk reads Telegram at the same instant, the desk
waits a second and tries again. "Run workflow" starts a shift by hand. It needs no secret beyond
`TELEGRAM_BOT_TOKEN` and `TELEGRAM_CHAT_ID`, and costs nothing (Actions minutes are free in a public
repository). Its log shows only how many taps it answered.

### Running it on GitHub Actions

`.github/workflows/desk.yml` runs the desk without a server. Weekdays at 12:08 and 13:08 UTC (6:08 AM
MT is one or the other, by season) it runs `scan`. At 3 and 33 minutes past each hour from 08:03 to 11:33
UTC (the thin early pre-market), at 12:30, 12:45, 13:30 and 13:45, then at 3, 18, 33 and 48 minutes past
each hour from 14:03 to 20:48 UTC it runs `intraday`, which logs your taps and,
from 2:30 AM MT and while the market is open, scans again (below); at 21:17 and 22:17 UTC, after the
close, it runs `review`, which grades the day's ideas, settles their paper tickets and logs your taps. GitHub can start a timed run hours late; a `scan` that starts after the day's last entry time (1:15 PM MT) still grades and settles, but makes no ideas for a session that is nearly over.
Each timed run logs what started it (GitHub's schedule, the desk's clock, or you) and how late it is
against its slot. A `scan` more than 90 minutes late, or an `intraday` run more than 30 minutes late,
sends no ideas: their prices would be stale. The log says why, and a late morning scan also tells you
on the phone (in quiet hours, 8:00 PM to 6:00 AM MT, the note waits for the next morning list). A late
scan whose other slot already ran that day (12:08 or 13:08 UTC) loses nothing: it says so in the log
and sends no note. A second start for a slot that already ran does nothing, so GitHub's schedule and the
desk's clock (below) can both fire without a double run. To run a timed run again after it went red,
use "Re-run jobs" on it (a re-run runs even though its slot already ran), or "Run workflow" with the
slot left empty. A slot typed in the future is refused, so it can't take a later run's place. A merge to main that changes the desk runs
`status` once, which rebuilds the
dashboard at once. A merge run only reads: it waits in its own queue, so it can never push a timed run
out of line, gets no phone access, and saves nothing to the ledger. GitHub starts a fork with scheduled runs switched off; every run on main (a merge,
a run by hand, the morning scan) switches this workflow's schedule back on through the API, and if
the Actions tab still shows scheduled runs as disabled, its Enable button does the same. It also checks taps at 02:47 UTC every night and 14:47 UTC at weekends, so no tap
waits longer than Telegram's one-day limit. The Actions tab's "Run workflow" button runs `telegram test`, `telegram check`,
`scan`, `intraday`, `status` or `telegram chat-id --send` by hand; the last has the bot send you your chat ID in
Telegram, so you can set up from a phone and the ID stays out of the public run log. It needs three repository secrets (Settings > Secrets and variables >
Actions): `TAURIC_API_KEY`, `TELEGRAM_BOT_TOKEN` and `TELEGRAM_CHAT_ID`. Five more are optional, and
the desk runs without each: `ALPACA_API_KEY_ID` and `ALPACA_API_SECRET_KEY` (minute-bar paper fills),
`ANTHROPIC_API_KEY` (the case against), `ALPHAVANTAGE_API_KEY` (the earnings blackout) and
`LEDGER_BACKUP_PASSPHRASE` (the ledger backup, below; it also encrypts the ledger kept between runs).

**What the public run log shows.** The repository is public, so the run log is too. The desk's own output
(tickers, levels, ideas) goes to a file kept inside the encrypted ledger, and the log shows only the exit
code, a line count and the last lines with every symbol and number masked. The ledger itself (your taps,
notes and own fills) is cached between runs encrypted with `LEDGER_BACKUP_PASSPHRASE`, because
pull-request runs can read a public repository's caches. Without that secret nothing is cached: the
run fails red and says why, so set it. Old plain caches named `desk-ledger-...` from before the switch
are deleted by the workflow itself once a run on main has saved an encrypted one (the `desk-vault-...`
caches); don't delete those by hand. The code and the paper ideas on the dashboard stay public.

No alerts are made on market holidays or weekends (`src/core/calendar.ts` knows the NYSE calendar,
and early closes move the out-by time to 15 minutes before a 1 PM ET close); grading still runs. A
weekday job also re-enables the workflow, since GitHub turns scheduled workflows off after 60 days
without repository activity.

After each run on `main` the workflow rebuilds the dashboard (`npm run desk -- dashboard`) and
publishes it with GitHub Pages: every logged idea with its levels and status (Open, Hit target, Hit
stop, Expired, Out at time stop) and the paper account's running score against SPY. The repository
is public, so the page shows only what the desk computes from market data, never taps, pass notes or
secrets. Turn it on in Settings > Pages with GitHub Actions as the source. The repository's other
Pages workflow (`pages.yml`, the project site) publishes to the same address when the main README
changes; the next desk run puts the dashboard back.

The ledger carries over between runs in the Actions cache, separate from any ledger on your own
machine. GitHub drops a cache after 7 days without a run. With `LEDGER_BACKUP_PASSPHRASE` set, each scan on
`main` also saves the ledger as an encrypted artifact (AES-256, kept 90 days; artifacts of a public
repository can be downloaded by signed-in users, hence the encryption), and a run that finds no cache
restores the latest backup. Without either, the run starts a new ledger and says so with a warning. Don't run `telegram listen` elsewhere at the same time: whichever
reads a tap first logs it in its own ledger.

### The desk's clock (cloud server)

GitHub's own schedule can start a run hours late, or not at all. The fix is a clock on the same small
cloud server that runs the IBKR bridge (`desk/broker/CLOUD.md`, "The desk's clock"). Systemd timers
there start every timed run on the minute (`scan`, `intraday`, `review`, `futures`, `crypto`, the
overnight and weekend `telegram check`, Saturday's `weekly` league and the Saturday `lab`), at the same
UTC times as the schedule in `desk.yml`, by asking GitHub to run the workflow ("workflow_dispatch") with the command
and the slot it stands for. It needs one token in the server's `.env`: `GITHUB_TOKEN_DISPATCH`, a
fine-grained token for this repository only, with Actions: read and write. If GitHub won't start a run
after three retries, the clock tells you on Telegram.

GitHub's schedule stays on as a backup. Both can fire for the same slot: the desk notes each slot it ran
in the ledger, and the second start says "already ran" and does nothing. The `desk` queue runs them one
after the other, so they never run at once. That queue holds only one waiting run, and a newer one
cancels it, so a small gate job keeps GitHub's spare runs out of it: a 15-minute scan more than 30
minutes late, and, once the repository variable `DESK_CLOCK` is `on` (set it when the clock is
installed), every GitHub copy of a 15-minute scan. GitHub's copies of the other runs still queue as the
backup, so a late one can still push out a waiting clock run; the slot then runs from GitHub's copy if
it is in time, or the health check for it alarms.

### Ask about a stock, and a watch list

Send the desk bot `/ask TSLA` (several at once is fine) and the desk answers on its next run, within
15 minutes in market hours or else at the next morning scan: a score out of 10 from four parts
(trend, momentum, news and risk, each marked helping or hurting), a plain-words why, and whether any
live strategy has a setup on it now. The answers stay in Telegram: the app's data is public, so it never lists the stocks you ask about or watch.

`/watch TSLA NVDA` adds stocks to a watch list (up to 20), `/unwatch TSLA` drops one and `/watchlist`
shows it. A watched stock's first check sets its starting score; when the score later moves 1.5
points from there, the bot messages you. Those pings count inside the daily alert limit, at most two
a day. Between 8:00 PM and 6:00 AM MT they wait quietly and arrive in the morning list. The app's Ask about a stock card copies a `/watch` or `/ask` command for you to paste into the bot:
the app itself never messages anyone. `/help` lists the commands. In the public Actions log the desk
says only how many checks it ran, never which stocks.

## Alpaca

The repository registers Alpaca's MCP server in `../.mcp.json` with only its stock data and news tools
(`ALPACA_TOOLSETS=stock-data,news`, 18 read-only tools), and `../.claude/settings.json` blocks its order
tools by name in case that setting is ever removed. It reads `ALPACA_API_KEY_ID` and `ALPACA_API_SECRET_KEY`
from the environment. The desk's own code reads the same two names for minute bars, live and
pre-market prices and daily bars for stocks and crypto (`src/data/alpaca.ts` and `alpacaDaily.ts`,
`data.alpaca.markets` only, SIP feed first, then the free IEX feed). A free
Alpaca account's market-data key is enough; the desk never calls Alpaca's trading API.

## Your own trades, the self-review and the lessons page

- **Copy-ready order.** Every alert ends with an order ticket to copy into your own app by hand: symbol, side, quantity, a stop-limit entry (stop at the near end of the range, limit at the far end), the stop, and both targets. A stop-limit can still fill later in the day after a gap past the far end; the paper engine counts that day as expired, so the ticket says to cancel it if the stock opens past the far end. The desk places, changes and cancels nothing, anywhere.
- **Real vs paper.** After you tap Paper trade it, reply to the "Your fill" question with your entry and exit. Send `/scorecard` to the bot for your results beside the paper results on the same alerts. It stays in your chat: Actions logs show only how many taps and replies were handled. Broker API keys for individual accounts can trade as well as read, so the desk holds none and the log is by hand.
- **Self-review.** After each grading the desk checks its own record. It reads whole days: the latest ones that hold 20 or more graded ideas over at least 5 days, every day counted once however many ideas it had. A champion whose average there is below zero, or that falls 8R below its best, is benched (its ideas are graded in shadow, never alerted) until that average is back above zero and it is less than 8R below its best. The crypto and futures scans follow the same bench. A champion more than two standard errors below its backtest is flagged. A challenger with 30+ graded ideas, a cautious floor above zero and a better record than the champion is flagged as a candidate. Only the league promotes (below), from the same kind of forward record; no recipe file is edited. Each change goes to Telegram once.
- **Lessons learned.** `desk/lessons.json` lists what has gone wrong for other trading bots and backtests, with sources, and what the desk does about each. The dashboard publishes it as `lessons.html`.
- **The learning log** (`src/report/learningLog.ts`). Every call the learning loop makes is kept as one dated, plain line: a bench or a return, a drift flag, a promotion candidate, probation passed or failed, the league's promotions, retirements and bred challengers, the Doctor's diagnoses and council seats. Strategy names and R only, never a ticker. Each Saturday, ahead of the weekly report, a short WHAT THE DESK LEARNED message lists the last seven days' calls (bred challengers counted, not listed) and WAITING ON: each champion's next bench check, the challengers closest to the league's 20 graded ideas, and probation progress. `lessons.html` lists the newest 40 calls under "From its own record". It records and reports only; nothing reads it to size, alert or change a recipe.

## The strategy league, Monte Carlo and the research scout

- **Monte Carlo.** `lab/montecarlo.ts` reshuffles each symbol's real days, in blocks of five, into synthetic price histories and replays a recipe on each. A recipe that only worked because of the exact order of the past shows a weak middle and a wide spread.
- **The league** (`npm run desk -- league`, and on Saturdays in Actions). Every recipe file, plus variants the league breeds from the champions (one setting nudged at a time), is tested the same way: the newest six months as a hold-out, 50 Monte Carlo runs, and its forward paper record. A challenger is promoted only when it beats the champion on the hold-out by at least 0.1R a trade over 30+ trades, is positive in at least 70% of synthetic histories with a better median, has a forward record of its own (20+ graded shadow ideas, an average no worse than the champion's, and a cautious floor above zero), has a hold-out deflated Sharpe of 90%+ counting every variant ever bred (they are all tested on the same months, so the best of many looks good by luck), does not look too good to trust on the hold-out (same check as the lab; marked on the league page), and beat the champion on the same days in forward paper trading (see Weekly review, monthly upgrades below). A backtest alone never makes a champion, and a strategy family changes champion at most once every 28 days. Every new champion starts on probation at half size for its next 10 graded ideas, and the weekly league report on Telegram says so. Weak challengers are retired. There is one champion a side, and only champions send alerts. Open-anchored recipes are graded only, never promoted. To avoid fooling itself, the league caps variants (2 bred per champion a round, 8 active challengers, 40 ever) and logs every test as a trial. Its calls live in the ledger, so a recipe file marked retired stays retired.
- **The research scout** (`npm run desk -- scout`, and on Saturdays). It searches GitHub and arXiv for active trading repositories and new papers, then lists the new ones on the league page and in Telegram for you to look at. It never adds code or recipes by itself. The guard lets it read only those two search endpoints.
- **Is the edge real?** Each backtest prints the deflated Sharpe ratio (Bailey and López de Prado): the
  chance a recipe's edge is real once you allow for every variant in the trial ledger and for skewed
  results. 95% or more is strong; under 80% could be luck. It also splits results by market mood (SPY
  above or below its 200-day average), so a recipe that only works in one kind of market shows it.
- **Yardsticks** (`lab/benchmarks.ts`, in the weekly league run). Every graded alert is set beside, over
  the same days and on the same side: a stock drawn at random (fixed by the idea's id) from the same SEC
  industry group in the scan list, SPY bought and held, and a plain rule that takes the side only when
  the stock's close agreed with its 50-day average. For each agent with 10+ graded ideas, a straight-line
  fit against SPY splits its average into the market's part (beta) and what is left. Sector lookups need
  `SEC_CONTACT_EMAIL` and are capped at 200 a run; without it the peer comparison is skipped. SPY and
  the trend rule are saved at once; while the sector list is still being filled in, the peer is added on
  a later run. The league
  page shows averages only, never single trades.
- **Baselines in the lab.** Out of sample, a strategy must also beat taking its side on every day on the
  stocks it traded (for the same hold), and a one-feature regression (the last five days' move,
  fitted on the years before the test) traded only when its forecast favours the side.
- **Fills and timing.** Plans are drawn from a finished session and graded on the next one: entries fill
  at the entry stop or at the open when the session gaps into the range, slippage is charged on fills
  and stop exits, a bar that touched the stop counts as stopped, and the lab triples the slippage. Live
  news and filings are read only at scan time, and the lab uses no news at all (a gap on heavy volume
  stands in for it), so nothing is used before it was published. Stops, targets and size come from code
  only: AI agents can veto or comment but never set them.
- **Plain alerts.** Each Telegram alert opens with one plain line, e.g. `AAPL Buy 8/10: buy $190.00,
sell $196.00, out at $187.00. Why: ...`, then a link to that idea's card in the phone app, then the full
  detail. The link points at the repository's GitHub Pages site (set `DESK_APP_URL` to use another
  address). The evening grading sends one "Today's results" message: each alert that hit its target or
  stop, any outlier review with its link, and the recap. A trade you tapped Paper trade it on still gets
  its own card. The weekly league run sends one report instead of separate messages.
- **Same-day mode.** The intraday scanner puts the day's movers first: a stock is "in play" when it
  opened 2% or more away from the prior close, or has moved at least one 14-day ATR since. In-play ideas
  get the daily budget before stronger-scoring quiet ones, and their reason starts with the tag (for
  example "in play (gap +3.1%, +1.4 ATR)"). The tag is text for you to read; nothing grades by it yet. It uses price only,
  because the free live feed sees one exchange's volume. Every long alert also says how much settled cash
  the ticket needs and warns that buying with unsettled sale money and selling the same day is a
  good-faith violation. Sizing already never reuses the day's proceeds. Trades still close by the
  out-by time.
- **Earned vote weight and the deputy.** Each AI specialist's vote counts by its record: how much
  better its takes did than its passes, shrunk toward an even say while it has few graded votes, and
  capped between 0.5 and 2 so no seat can dominate. The tally on each alert shows the weighted take share
  once any seat has earned a different say, and the trade score's agreement check uses the same weights.
  The best seat with at least 20 graded votes and a better-than-even record is the deputy, named in the
  weekly report. A seat's weight also knows the market mood: see Scorecards below. Helm, the Captain (formerly "the Chief", the overseer), keeps the final say: the weights only shape the score and the
  tally, never the rules, and no agent can trade.
- **Trade score, journal and outlier reviews.** Every alert gets a score from 0 to 10 to two places
  (9.56/10), labelled rough until 50 filled trades are graded. It weighs seven checks: setup strength, the
  strategy's record, the market trend, volume, reward vs risk, the desk's agreement and the agent's
  record. The weights refit once a month, once 60 filled trades are graded, and the score an alert went out with is
  never changed. After grading, a post score rates how it went (result, how much of the best move was
  kept, how calm the path was). The app's Journal lists every idea with its score before and after, with
  search and filters. Results shows how often each score band won, mean and median R per strategy and
  desk member, and a lessons-learned list. Advanced shows the run log and the weights. When a trade
  lands far from its score either way (a big miss or a big beat), the desk writes a review: the open and
  any gap, the market that day, nearby news and filings, which checks and desk members were right or
  wrong, and one rule change for the lab. Telegram gets a short note with a link to it. Reviews are built
  from data the desk already has, with no AI cost, and a suggested rule is never applied by itself: it
  waits for a lab test and a pull request.
- **Fancy alerts.** Each alert goes as a picture card in the phone app's colors (ticker, a Buy or Short
  badge, the 1-10 score as a meter, the chart with entry, target and stop lines, and the likely 5-day
  range as a purple band), with a short caption in bold with an icon per line (💵 entry, 🎯 target, 🛑
  out, 📏 range, 💡 why, ⏰ hold). Under it: the three tap buttons, then Open card (the idea in the app)
  and Details (the full alert as a message). A follow-up for a trade you took is a small green or orange
  card. Any picture or caption that fails falls back to the plain text alert. Pictures carry
  no account data. Samples: `docs/screens/telegram-*.png`.
- **Phone app.** The dashboard build also publishes an installable phone web app at `/app/` on the same
  GitHub Pages site (open it in the phone's browser, then Add to Home Screen). Five screens: Today (what
  needs you before the 1:15 PM MT cutoff, the market's direction, up to 5 idea cards in plain words with a
  1-10 score, and on each waiting idea Copy trade, I took it and I skipped it). Today holds the morning
  plans and intraday ideas for the session that is on, or the next one after the close. Moonshots, crypto,
  futures and swing alerts sit under Earlier, so every alert's card link opens. Then each idea's chart with its
  case for and against, a Copy trade button (one sentence to paste into your broker app's own assistant,
  e.g. "Buy AAPL near $189.50-$190.00, sell at $196.00, stop out at $187.00") and the ticket numbers, How it's doing (each desk member in plain words, a record card per strategy with trades graded, win rate, average R and a trend line, and a
  lesson from real graded trades), Scorecard (the road to 50 graded trades and the result against SPY, with a chart of the paper account against SPY since the first trade,
  with stats hidden until 10 are graded) and Settings (Simple, Standard or Expert wording, theme). Tap any
  dotted word for a plain explanation; the deeper panels sit under Advanced. It reads `app/app.json`,
  built from the same public data as the dashboard: no taps, notes, chat IDs, real fills or keys, and it
  cannot place an order. Code in `desk/app/` and `src/report/app.ts`.
- **Changelog.** The league page also lists every change to the desk with its reason: the league's calls, plus hand-made changes from `desk/changelog/`, one small JSON file per change
  (`<date>-<short-name>.json` with `date`, `change` (added, changed or removed), `what` and `why`), so pull
  requests made side by side never collide on it.

## Your own rules, in plain English

Text the bot a rule, for example `/rule buy when the close is above the 20-day high and volume is twice
its 20-day average`. Each night's check (02:47 UTC, outside market hours) has the rule writer, one of the
AI seats, turn it into a fixed, checked form: comparisons of prices, averages, highs and lows, RSI, ATR,
volume and % change, at most six conditions, plus the side, hold, stop and first target. It is never code,
and every field is checked before use. If the rule needs something daily prices can't show (news, earnings,
intraday times), you get a reply saying so. The lab then tests it with its usual checks on large caps and
small caps, and the result comes back by Telegram. A rule that passes joins the lab's next full retest
(once a quarter) and, if it survives, the council, like any library strategy; it never alerts just
because you wrote it. `/rules` lists yours. Up to three wait
at a time, two are tested a night, and the rules stay in the ledger, never in the public app. About 10
calls a month at most; it is off without the AI key and stops when the month's AI budget is spent.

### The nightly strategy swarm (off until you switch it on)

With `"swarm": { "enabled": true, ... }` in the `ai` block of `config/desk.json`, the nightly check also
has the AI draft `rulesPerNight` new rules (8 by default) in the same checked form. It is shown the last 40
drafts and why each failed, so it doesn't repeat itself. The lab tests every draft the same way it tests
yours. Only rules that pass are kept, sent to your phone and added to the lab's next full retest (and,
if they survive it, the council);
nothing alerts because the swarm found it. Every draft counts as a variant tried, so the luck filter gets
stricter as the swarm tries more. It has its own monthly limit (`monthlyBudgetUsd`, $40 by default, about
$8 expected) inside the desk's $500, and runs at most once a night.

## Strategy lab and council

The lab (`npm run desk -- lab`, and every Saturday at 03:23 UTC in Actions; a full retest runs once a
quarter) puts a library of plain-code rules through a luck filter, and the few that survive paper trade
together as a council. Stocks and crypto only: options and futures wait for paid data. No AI looks at the
past: the rules, the grading and every entry, stop and target are code.

- **The library** (`engine/library.ts`): 30 rules in six families (breakout, trend, momentum, pattern,
  catalyst, mean reversion), each tested long and short. A short reads the price history turned upside
  down, so one rule serves both sides. Three need minute bars in their true form (a gap-and-go at the open,
  a VWAP reclaim, a news catalyst); for now they run on daily stand-ins and say so.
- **Data and markets.** Large caps and ETFs from 2016 (as far back as the free daily bars go), small caps
  ($5 to $20) over the last three years only, and crypto from 2018. Today's lists are used for the past,
  so the results lean optimistic (survivorship); the luck filter is strict partly to make up for it.
- **Harsh costs.** At least 10 bps of slippage a side (three times the desk's usual), 10 more at the open
  or on a gap, 20 more for small caps, borrow fees for shorts by the day held (3% a year for large caps,
  20% for small), and for crypto 25 bps plus a 0.25% fee a side.
- **The luck filter.** Every try goes into the trial ledger. Each rule is tested walk-forward, quarter by
  quarter, and only in the market conditions (bull, bear or choppy) where it had already won before that
  quarter. To survive it needs 30+ out-of-sample trades, a positive average after costs, a 95% deflated
  Sharpe ratio counting every variant ever tried, a bootstrap floor above zero, and, after the luck haircut,
  a better Sharpe ratio than buying and holding SPY. The newest 12 months of the out-of-sample record
  (half of it when it is shorter) are a lock box: team-ups, refinements and the best variant of a rule are
  all chosen on the months before it, and a survivor must also make money in it, over 10+ trades. A record that looks too good to trust fails too: a 75%+ win rate, making over 3 times what it loses, or money made only on its biggest positions (usually a fill, look-ahead or sizing artefact). Then a
  look-ahead check (the replay is cut short and
  must give the same trades) and 30 Monte Carlo histories, at least 70% of them positive.
- **Team-ups and refining.** The best six rules a side are paired, and a pair fires only when both agree;
  pairs face the same filter. Each rule that did well before the lock box is retried with every other entry (break of the range,
  the open, a pullback limit) and exit (targets, a time stop, a trailing stop), and those variants count
  against luck too.
- **The council.** The top 10 survivors take seats; the rest wait as reserves. Each morning every member
  whose market condition it is today reads the watch list, and a stock is picked only when two or more
  members agree and more agree than disagree. Levels come from the member with the best lab record, sizing
  is the Risk Desk's fixed rule (never anyone's confidence), and the council has its own loss cooldown.
  Council picks are graded in shadow, never alerted, next to the best single member and plain SPY. Crypto
  survivors are listed, but their live paper trading comes in a later batch.
- **Kill rules.** Weekly, a council member 8R below its best live total, or losing over 20+ graded ideas,
  is benched and the best reserve takes its seat. The same 8R limit benches a league champion at once.
- **Replay any idea.** The exact bars and recipe behind every alert and council pick are saved;
  `npm run desk -- replay <id>` runs the rule again on them and checks it gives the same levels.

The lab takes up to two hours, so `lab --force` refuses to run on weekdays between 11:00 and 22:00 UTC,
when it would hold up the market-hours scans.

## Quinn, the quant desk (in shadow)

A formula that improves itself only when the change proves itself on data it never saw: plain Python in
[desk/quant](quant/README.md), no AI. Each Saturday (`.github/workflows/quant.yml`, 06:41 UTC) it fetches
ten years of daily bars again, tries up to 12 changes, each judged on unseen years through six gates with
every try counted for good, and writes `report.md`. Weekly review, monthly upgrades: it tries and logs
challengers every week, but the formula in use changes (a shadow promoted, the yearly refit adopted) at most once
per 28 days (a drift rollback to a safer version is always allowed); `report.md` says "would promote on <date>"
when a shadow qualifies early. Each weekday evening (01:19 UTC, Tuesday to Saturday,
after the close and some eleven hours before the morning scan) it scores the next session's picks.

The desk reads them in the morning scan, from `quant` in `config/desk.json`:

```json
"quant": { "enabled": true, "picksPath": "quant-state/picks.json", "alerts": false, "maxPerDay": 3 }
```

- **In shadow by default** (`alerts: false`): each pick (at most `maxPerDay`, strongest first) is recorded
  as an idea from Quinn with recipe `quant@v<version>` and graded beside everything else, never alerted and
  never ticketed, as challengers' ideas are. The picks must be for the session the scan plans; a missing,
  unreadable or stale file is one line in the run log, and the scan carries on.
- **Alerts** (`alerts: true`) only while the formula's status is _proven_ (it passed every gate and its
  shadow trial; never _unproven_, as the research formula is today, or _benched_). Then a pick goes
  through the Risk Desk with every rule (the shorts switch, the overnight limit, the daily budget after
  Rico's ideas, cooldowns, earnings), Hank's mood and the linked-trade check, and takes the same alert path
  as Rico's ideas. Mind the mismatch below before switching it on: the alert and its ticket are the
  desk's one-session day trade, not the quant's multi-day exit.
- **How a pick is graded.** Entered at the next open (levels drawn from the close move with the open),
  stop k ATR20 below as the quant sets it, held up to 10 sessions (the longest the desk's grader holds a
  recipe). The quant's exits run longer, so the desk uses the closest rule it has: `fixed10` exactly (all
  out at +3R, else at the close of session 10); `chand` and `donch` as a trailing stop 2 ATR (the planned
  risk) under the best close, where the quant trails 3 ATR (chand) or waits for a close under the prior
  20-day low for up to 120 sessions (donch); `half_be` the same with the stop to breakeven after a +1R
  session, but no half sold at +1R. Each pick's WHY line says which rule and what differs. The quant
  desk's own record (its live replay, in `report.md`) uses its own exits and is the one to judge it by.
- **The weekly league report** ends with `report.md`'s "What changed" (every bullet) and the champion's
  honest numbers (walk-forward, holdout, Monte Carlo, random picks, live record), split by the same
  long-message splitter. A report from before that Saturday's improve run says so (the run failed or is
  late). The app feed (`app.json`, `quant`) carries
  the formula's status and honest numbers (aggregates, no tickers) and the desk's own grades of its picks.
- **Private, until the trade day is over.** The state (formulas, `tries.jsonl`, `report.md`, the picks
  file) and the bars are kept only encrypted with `LEDGER_BACKUP_PASSPHRASE`, in caches (`quant-vault-`,
  `quant-bars-`) and a weekly encrypted backup of the state; the desk job only reads the state, for the
  morning scan and the weekly report. The picks the morning scan logs are in the desk's ledger, and the
  public dashboard leaves Quinn's shadow picks out until their trade day is over (then they are listed
  with their grades like every shadow idea); an alerted pick shows like every alert. Bars are licensed data: never committed or published. Weekdays fetch only the days since the last
  run (a stock a split or dividend re-adjusted is fetched whole again); Saturdays fetch everything.

## The desk team: Helm the Captain, the learning loop and ten AI seats

The desk is two layers. The code bots (the recipes, the Risk Desk, the grader, the league) make every
decision and run free. The AI agents debate, vote and write notes on top, in plain words, labeled "AI draft". None of them
can place, change or approve a trade, and every one is off until you add a key.

- **Helm, the Captain** (code, always on; called "the Chief" in the code). After every run it checks that the morning scan (by 9:00 New York)
  and the after-close review (by 6:30 PM) ran, and that the 15-minute scan hasn't gone quiet for 45
  minutes in the session. Each missed run is sent to your phone once. Its health report (runs, gate,
  the win rate and average result of graded ideas, benched recipes with their own win rate, average
  result and reason, probation recipes, kill switch, AI spend) goes into `desk.json` beside the dashboard, with
  `nextUpdateBy`: a reader such as Claude Duet who finds the feed older than that knows the desk itself
  stopped. `status` prints the same check.
- **The trade autopsy.** Every grade records how far price went the trade's way (MFE) and against it
  (MAE) before the exit, in R. The weekly league run prints, for each recipe with 10+ filled ideas, the
  average of each, the share of the best price its exits kept, and how many losers were +1R first. On
  daily bars the best price may have come after the stop that day, so it reads as an upper bound.
- **The learning loop** (code, always on; borrowed from Life City's garage, doctor and school). A
  champion that slips is benched (no alerts). On Saturdays the Doctor replays its last 40 graded ideas
  as they were and with one setting changed at a time, and keeps the change that helped most. Besides the stop, targets, entry and look-back, it tries a break-even stop after +1R, a trailing stop (both on a 3-day hold) and half size on gappers. The league promotes only 1-day holds for now, so a break-even or trailing change is bred and tracked but cannot replace the champion. Every replay counts as a try against luck. That is
  in-sample, so it proves nothing yet: the School breeds it as a challenger, and it replaces the champion
  only after beating it on 20 or more new forward ideas, plus the league's usual tests. A recipe coming
  back (reinstated, or a School graduate) is on probation: half size for its next 10 graded ideas,
  taken in whole days over at least 5. If those average above zero it's back to full size; if not, it is retired (or benched again when it is
  the only champion on its side).
- **More code bots after the gate.** Until the 50-trade gate is passed the league keeps 8 active
  challengers (40 ever); after it, 40 active (160 ever), so roughly 10 bots now and 30 to 50 later.
- **SEC filings** (free, optional). With a `SEC_CONTACT_EMAIL` secret or repository variable (any
  address the SEC can reach; it asks for one in each request), each stock alert gets a line on its 8-Ks and insider Form 4s from
  the last 3 days. The guard allows only the SEC's ticker list, filing histories and filed documents.

The ten AI seats are six strategy specialists, Ivan, Helm the Captain, the rule writer and the strategy swarm
(`npm run desk -- team` lists them, whether each is on, and the month's spend). Each specialist owns a
book of strategies by style and hold length, and the league's code-bot challengers are bred underneath it, trying to beat its champions
through the hold-out, Monte Carlo and forward tests. Winners are promoted, and losers are benched
through the Doctor, School and probation loop above.

| Agent                   | Owns                            | Does                                                           |
| ----------------------- | ------------------------------- | -------------------------------------------------------------- |
| Rico, day-trade longs   | day-trade long breakouts        | votes in each debate; weekly note on its book                  |
| Sasha, day-trade shorts | day-trade short breakdowns      | votes in each debate; weekly note on its book                  |
| Duo, 2-day swings       | 2-session holds                 | votes in each debate; weekly note on its book                  |
| Tre, 3-day swings       | 3-session holds, long and short | votes in each debate; weekly note on its book                  |
| Wes, week-long swings   | holds of 4 sessions or more     | votes in each debate; weekly note on its book                  |
| Mo, moonshots           | the high-risk moonshot list     | votes in each debate; weekly note on its book                  |
| Ivan, the case against  | (no book)                       | the strongest reason not to take each alert                    |
| Helm, the Captain       | (no book)                       | evening recap; weekly memo on health, votes, league, your taps |
| The rule writer         | (no book)                       | turns each /rule you send into the form the lab tests          |
| The strategy swarm      | (no book)                       | drafts rules nightly for the lab; off until you switch it on   |

**Saved answers.** Each call's exact question and answer are kept in the ledger for 180 days, also when the
seat declined, was cut off or the call failed, so what an agent said can be checked against how the ideas did.
It is a record only: nothing reads it to pick, size, vote or alert, and it never goes on the dashboard, the
phone or GitHub's logs, which are public. On a computer that has the ledger, `npm run desk -- answers --days 5`
prints them.

**The debate.** Before a batch of alerts goes to your phone (at most one debate in each of four windows, New
York time: the pre-market list, after the open to noon, the afternoon and after the close; up to
`ai.debatesPerDay`, default 4, a day), every specialist sees every idea, with Ivan's case against already on it, and votes take or pass
with a conviction from 1 to 5 and a reason. Each alert gets a DESK VOTE line: the count, the owner's
vote and the strongest dissent. The votes are information. They never size, approve or block anything.
The code keeps every vote and scores each specialist once the ideas are graded: how the ideas it voted
to take did against the ones it passed on. That score goes into its next debate and its weekly note,
and every Saturday the weekly league report carries the DESK VOTES board, with the deputy and the
vote weights. A specialist that keeps voting wrong is told so, with numbers.

**Cost.** At Claude Opus 5.5 prices ($4 a million input tokens, $20 output) the estimate is about $13 a
month: Ivan about $3.84, each specialist about $1.40, and Helm, the Captain, about $1. A debate happens only when
alerts that already passed every code check are going out; with a debate in all four windows every
trading day it could reach about $20. `ai.monthlyBudgetUsd` in `config/desk.json` caps it at $500 (spend
stays near the estimate; the cap is a ceiling, not a target): once the month's spend reaches the cap every agent goes quiet until the 1st, and Helm, the Captain, says so.
`ai.dailyBudgetUsd` caps a single day at $20: past that, every agent goes quiet until the next day
(UTC). Your phone gets one warning when the month passes half of its cap, and one more at 80%. Turn one
agent off with `"ai": { "seats": { "week": false } }`.

**To turn them on:** add the `ANTHROPIC_API_KEY` repository secret (Settings > Secrets and variables >
Actions). Nothing else changes; without it the desk runs exactly as before.

**Specialists, the panel vote and hold lengths.** Every recipe is a specialist (one setup, one side,
one hold) with challengers bred underneath it. Each alert carries a PANEL line: how many other
strategies flagged the same stock that morning, and on which side. Swing siblings of the champions hold
2, 3 or 5 sessions (wider 1.5 ATR stop, targets at 2R and 4R, flat at the last close); they are graded
only, and each Saturday a HOLD LENGTHS board compares them with day trades. Backtests also split results
by quarter of the year. How it all fits, and why the AI never promotes its own ideas:
[docs/self-improvement.md](docs/self-improvement.md).

**Market-trend skills.** The free claude-trading-skills pack (tradermonty/claude-trading-skills on
GitHub) is a set of Claude skills for reading market trends in your own Claude sessions. It isn't
copied into this repository: install it in Claude following its own README.

## Weekly review, monthly upgrades

The owner's cadence: the desk **reviews every week and upgrades at most once a month**. The Saturday
`weekly` job works out and reports every comparison below each week, but anything that changes how the
desk behaves because of its results takes effect at most once every 28 days for each thing that changes
(`src/flow/cadence.ts`): a strategy family's champion (one agent's slot on one side, e.g. `rico-long`),
the trade score's weights, the vote weights, the mood gate and the scoreboard's tiers. When something qualifies early, the
weekly report says when it would take effect ("would promote on 2027-01-12"). Safety calls keep their
own timing and are not upgrades: the kill switch, a bench, probation and the drawdown halt act at once,
as before.

The rule against fooling itself: every change needs a minimum number of trades, small samples are shrunk
toward the overall record, wins must hold out of sample, and every comparison is made on the same days.

- **Market mood on every idea** (`src/risk/mood.ts`). Every idea is tagged, as it is recorded, with the
  market mood of its signal day: the trend dial (up, caution or down: the three-step dial from
  `risk/regime.ts`) crossed with how wild the market is (calm, normal or wild: SPY's 20-day ATR as a share
  of its price, ranked against exactly its trailing 252 sessions; the bottom third is calm, the top third
  wild). It reads only bars up to that day, so a mood never knows what came after it, and only a fixed
  stretch of them: the dial is walked forward from 250 sessions before the day, never from wherever the
  bars start. So the live scans (which fetch SPY back about two years for it), the back-fill and the lab
  give a day the same mood; without the full stretch it is unknown, never a different label. The tag is kept in the
  ledger's `moods` table, on every path (morning, intraday, swing, moonshot, crypto and futures scans,
  council and shadow ideas). Older ideas are back-filled from SPY's bars (and SPY bars kept in replay
  snapshots); one the bars don't cover is marked unknown. The morning list opens with today's mood in one
  line, e.g. `Market mood: uptrend, calm`. The lab uses the same function.
- **Results by mood** (`src/report/moods.ts`). The weekly report and the phone app's How it's doing
  screen show, for each champion and each desk seat, where it does best and worst: graded trades, win
  rate, average R and, where the yardsticks have one, the result against a random same-sector stock. A
  mood counts only with 15 graded trades; under that it says "too few".
- **Scorecards** (`src/flow/scorecards.ts`). One weekly SCORECARDS block with a line for every desk
  member: each specialist's votes and weight (and its weight in each mood where that differs), Ivan's
  case against (did the alerts he objected to do worse than the ones he cleared? "too few to say" under
  15 of each), each of Rico's strategies, Mo's moonshots, Hank's trend-dial vetoes (did the ideas it
  turned down lose?) and Helm, the Captain's benches and mood holds (their ideas are still graded in
  shadow). The Captain's run-health warnings are about the desk, not trades, so they are not scored.
  A seat's vote weight in today's mood comes from its edge there (takes minus passes), shrunk toward its
  overall edge by n / (n + 30) of the way, where n is the effective size of that difference (4 x takes x
  passes / (takes + passes), so one lonely pass can't decide it), then made a weight the same way as the
  overall one. Under 5 takes or 5 passes in the mood, or under 10 effective votes, the mood uses the
  overall weight; the 0.5 to 2 floor and cap still hold. The debate's tally and the trade score use the
  weights in force for each idea's mood; the weights in force change at most once a month. A trade score
  worked out after its idea was graded counts every vote once, since the weights were learned partly from
  that idea's own result.
- **The mood gate, proven only** (`src/lab/moodGate.ts`, `"moodGate": { "enabled": true }` in
  `config/desk.json`). Each week the league replays every champion over its three-year window and tags
  each trade with its mood. A champion is held back in a mood (its ideas graded in shadow, never
  alerted, with the reason on the idea and in the morning's alert file) only when the lab proves it
  loses there. The mood's own trades are split by month into an earlier and a later half that share no
  trade and no month. The earlier half must lose on its own (15+ trades over 4+ months, a t worked out
  by month, since trades in one mood bunch up by day and by episode, past Student's t at 5% split across
  every mood searched for that champion, and never weaker than -2), then the later half must lose on its
  own too (the same minimums, at 5%). One bad week is one month, so it can never bench a champion. And
  the champion's own forward ideas in that mood, from the live universe (held ones are still graded in
  shadow), get a say: 15+ of them averaging zero or better and nothing is held back. Only ideas the desk
  would otherwise have alerted are held: one the Risk Desk, Hank or the linked-trade check turns down is
  recorded as turned down, with their reasons. Anything short of all that is noise, and the champion
  trades as usual. A new verdict, or lifting one, waits for the monthly upgrade; a week the lab has no
  SPY prices changes nothing (the holds and the monthly clock stand, and the report says it wasn't
  re-checked). Set `enabled` to false to switch it off.
- **Champion against challenger** (`src/lab/paired.ts`, in the league). Any improved version (a bred
  variant or a School graduate) runs on paper beside the champion and only takes over if it wins over
  time. Besides the league's backtest, Monte Carlo and forward tests above, its forward ideas are paired
  with the champion's on the same days (the same stock where both took it, otherwise the day's average
  against the day's average; days only one of them traded are left out). It needs 30+ pairs over 6+
  months, an average difference above zero with a t worked out by month (trades in the same month move
  together, so they count as less than independent) that clears Student's t at 1% with one less degree
  of freedom than its months (about 3.4 with 6 months, never under 2), split across the challengers
  tested for the slot at once, and no mood with 15+ pairs in which it did worse. Every week the report
  shows each challenger's same-days numbers, but the decision is made once per 28 days a family: a real
  look (enough pairs and months) uses up the window whatever it finds, so a challenger can't win by being
  looked at every week until a lucky one. The new champion still starts on probation.

## Forward tests (in shadow)

Filters the desk's research found promising on old data, checked on the desk's own new graded ideas,
which none of them was chosen from (`src/lab/experiments.ts`, in the Saturday `weekly` job). Each filter
is written down with the first signal day it counts (Dec 16, 2026, when the ledger started fresh).

- `trend-200d`: keeps an idea when the stock closed on the trade's side of its own 200-day average.
- `rs-spy-63d`: when the stock beat SPY over the last 63 sessions (a short: lagged it).
- `spy-50d`: when SPY closed on the trade's side of its 50-day average.
- `volume-1p5x`: when the signal day traded 1.5x its 50-day volume. The research found no edge here, so
  it is a check that the test finds nothing.

- **Tagging.** Each graded, filled stock idea is tagged once, from that stock's and SPY's daily bars up to
  its signal day, never a bar after it; with too few bars, or none on that day, the tag is "can't tell" and
  the idea is left out. At most 150 stocks are fetched a run; the rest wait for the next one. Crypto and
  futures stand-ins are left out.
- **The verdict.** The ideas a filter keeps are set beside the ones it would drop, month by month (ideas in
  one month move together, so each month counts once). A filter needs 30 ideas a side over 4+ months, a t
  on the monthly gaps past Student's t at 5% two-sided split across every filter, and an older and newer
  half of the months that agree. Short of that it says "too few yet" or "no clear difference".
- **Shadow, always.** Each Saturday the weekly report has a FORWARD TESTS block, one line a filter, and a
  changed verdict goes in the learning log. A filter that proves itself is reported as worth switching on;
  switching it on is a code change for you to approve. A test checks that nothing in the trade paths reads
  this file. Quality and big-fund (13F) filters need SEC data on every stock and come later.

## QQQ paper trackers (reporting only)

Two rules from posts on X, followed on paper on prices nobody had seen when they were written down
(`src/lab/qqqTrackers.ts`, in the Saturday `weekly` job). Neither proved an edge on past prices: both made
less than holding QQQ, and neither passed the check for luck. The first session that counts is Dec 28, 2026.

- **Opening breakout.** Buy QQQ a quarter of yesterday's true range above the open, or sell it short the
  same distance below. The stop is the same distance from the entry, and goes to the entry price once the
  trade has gone half that range in favor. At most three entries a day, none from 1 PM New York time, and
  everything is closed at 3:55 PM. Each trade risks 1% of the account and never uses more than its cash.
  Cost: 0.01% a side. Past test, 2020 to 2026: about 10% a year, worst fall 22%.
- **Daily dip.** When RSI(3) closes under 22, the 100-day average is higher than five sessions ago and the
  close is at least 1% under the 10-day volume-weighted price, buy the next open. Sell at the first close
  with RSI(3) over 55. No stop. Cost: 0.10% a side. Past test, 2019 to 2026: about 5% a year, worst fall
  11.5%.
- **The record.** Each Saturday the finished sessions are read from the desk's minute and daily bars and
  added once to the ledger; only results are kept, never prices. A session without prices waits for a later
  run. The weekly report has a QQQ PAPER TRACKERS block, one line a rule, with holding QQQ beside it. It says
  "too early to judge" until there are 250 breakout sessions or 20 closed dip trades.
- **Reporting only, always.** The trackers send no alerts, open no paper tickets and change no picks, sizes
  or limits. A test checks that nothing in the trade paths reads this file.

## The scoreboard (in shadow)

A ranking of how much **evidence** each strategy has, not how much it made. It runs in the Saturday
`weekly` job after the scorecards (and on its own with `npm run desk -- scoreboard`), reads only the
desk's own record, and **changes nothing**: no share count, veto, alert, ticket or recipe status. It is
switched by `"scoreboard": { "enabled": true, "shadow": true }` in `config/desk.json`; `shadow` must be
`true` (a config with `shadow: false` is refused: the mode that changes sizes is not built), and
`enabled: false` or no entry skips the round and the app card. It fails neutral: an error in it is caught,
the weekly report says it could not run, and every size stays at base.

- **The evidence** (`src/lab/scoreboardCells.ts`). Every forward graded, filled idea (alerted or shadow,
  worst case) goes in a cell of strategy x asset class (stocks, crypto, futures stand-ins) x market mood
  (the stored mood tags, `risk/mood.ts`), with roll-ups per strategy and per asset class. A strategy is
  its recipe id, challengers included, without the intraday, crypto or futures suffix; the quant desk's
  formula is `quant@v1`, `quant@v2`, and so on. The league's own hold-out replay (`league:table`) is read
  beside it. Nothing comes from a file outside the ledger. A cell with under 15 graded trades says "too
  few" and gets no score.
- **The two halves, and what they are not.** A cell's trades are cut in two by date. The walk-forward
  part reads the **older half** only and the **recent-half check** reads the **newer half** only, so the
  two share no trade. **This is not a held-out lock box.** Nothing was sealed away: the desk saw both
  halves as they happened, and the older half is not "tuned on" either, because nothing is tuned on the
  desk's own ideas here. What the check does say is that the newer half has to agree with the older one:
  a record that only worked early does not pass. (The strategy lab's lock box, a sealed replay window, is
  a different thing and lives in `src/lab/lab.ts`.) The headline p and the t cover the whole record.
- **The score** (`src/lab/scoreboard.ts`), 0 to 100, ten visible parts: the older half's average R after
  costs (20, as a month-clustered t out of 3), the recent half (20, by trades out of 30), the month-clustered
  p (8), the random-entry share (7), the multiple-testing correction (5), stable across years (10), stable
  across the strategy's other cells (10), drawdown (5), sample size (5) and surviving double costs (10).
  Caps: a failed recent-half check (a positive average over 30+ trades in the newer half, 15+ for crypto
  and futures) or a failed correction holds the score at 40 ("unproven"); too few trades holds it at 20
  (stock cells need 100 trades, crypto and futures cells 50). A **champion-candidate** also needs 60+
  trades over 6+ months; a **reject** needs 30+ trades over 3+ months. Tiers: champion-candidate,
  promising, unproven and reject. Confidence is worded from how much record there is: a champion-candidate
  with under 200 trades or 12 months is "Low (a short record)", never "Moderate". The weights and caps are
  frozen; a change to one waits a month. Reports rank and headline by the **capped** score; the raw points
  before the cap are shown only beside it.
- **Why a p of 0.001 from a few months is not believed.** The headline p comes from Student's t with
  months - 1 degrees of freedom on the month-clustered average, which stays large when there are two or
  three months. The month-block bootstrap is shown beside it for reference, scores nothing, and returns
  nothing under 6 month blocks (resampling two or three blocks can only give extreme answers).
- **Counting every try.** The correction counts the variants in the trial ledger, but never fewer than
  1000 (a frozen floor for the research search that left no rows), plus one for every weekly look at the
  record so far, plus every cell tested. Bonferroni uses all of that and holds whatever the dependence.
  The false-discovery q (Benjamini-Hochberg) is worked out over one test per strategy only, because the
  asset class and mood cells re-use a strategy's own trades and would count one result several times; those
  cells have a Bonferroni p and no q. The weekly looks are counted rather than waved away: a tier cannot
  rise on one lucky week anyway (below), and each look adds to the count.
- **Random entries cover alerted ideas only.** Only alerted ideas are given a random same-sector peer (the
  yardsticks, `src/lab/benchmarks.ts`), so the random-entry share describes that subset, with its own count
  kept in the stats (`randomN`), while the other numbers cover every graded idea in the cell. The share is
  worked out only with 10+ ideas that have a peer and 6+ months, and is not mixed into the average. The
  old average-above-random penalties were never fed and have been removed.
- **Pacing.** A strategy's first scoring is held at **unproven** whatever the evidence says (it never goes
  straight to champion-candidate or to reject). A tier then moves **up** at most one rank per 28 days
  (`flow/cadence.ts`, kept under `scoreboard:upgrade:<strategy>`, and an older `upgrade:scoreboard:<strategy>`
  key is carried over once). A tier moves **down** at the next weekly review, with no wait: a move that
  cuts risk is never delayed, and a fall restarts the wait for the next rise. The weekly report says which
  moves are waiting ("would move X from unproven to promising on 2027-01-13"). The pacing dates, the tiers
  and the table rows are written in one transaction, and running the round twice on the same day gives the
  same tiers and reports the same changes.
- **The allocation rule, as a "would size" value** (`src/lab/scoreboardSize.ts`). Per strategy, the size
  multiplier it would get, written to the `scoreboard` table and the weekly report and applied nowhere.
  The default is 1.0 (base size); unproven and promising strategies stay there. It only subtracts until a
  strategy has earned more: a **clear loser** (tier reject, 30+ trades over 3+ months, a one-sided t at
  5%, and both the older and newer halves below zero) would go to 0.5 on the day that rule is first met
  (the date is stored under `scoreboard:losers`) and to 0 only 28 days after that day, so a tier that has
  been reject for a long time does not skip the half-size step. A size above 1.0 needs the tier in force
  AND this week's tier to be champion-candidate, with a forward record that clears every gate (60+ trades
  over 6+ months, a positive floor, drawdown under 12R, deflated Sharpe 0.95, the league's replay
  agreeing), and then only 1.25. The drawdown halt forces 1.0. No strategy is near that today.
- **The weekly block** (`src/report/scoreboard.ts`, at most 25 lines): strategies scored and too few, tier
  counts, the top 5 and bottom 5 by capped score, what changed this week, tier moves waiting for a date,
  the would-size values, the next date a tier may move up and why the best is capped. When the block is
  long the ranking is shortened first; the would-size, next-date and capped-why lines are never cut. It
  says "No strategy has a proven edge" until a champion-candidate is in force, and then still calls it a
  candidate.
- **The phone app** shows a Strategy scoreboard card under Market mood: tier counts, up to five strategies
  with tier, score and confidence, the clear losers and the next date, with the line "Ranked in shadow; no
  money is moved by this score." The card is aggregates only: no ticker, fill, level or chat id. The feed
  gets it from `scoreboardFeed` in `src/report/scoreboard.ts`, and a test builds the feed that way.
- **Shadow, enforced by tests.** A test dumps every table in the ledger and every state key outside
  `scoreboard:` before and after a round and requires them to be identical; another checks that nothing
  under `src/risk`, `src/exec`, `src/notify`, `src/flow`, `src/engine`, `src/agents`, `src/data` or
  `broker/` imports a scoreboard module or reads a `scoreboard:` key.
- **Not built.** Anything that applies the multiplier (no code path reaches `riskDesk.ts`, `exec/` or the
  broker), the 1.5 step (it needs a second year to agree), and trial sleeves and the kill rule for new
  ideas (nothing new is sized from the scoreboard).

## After-close swing alerts

The swing recipes (holds of 2, 3 and 5 sessions, and the 3-session short) run in the evening review,
on the day's finished bar, so an idea reaches your phone after the close (about 2:30 to 3:30 PM MT),
with the Paper trade it, Pass and Kill switch buttons. Each comes with a bracket ticket to type into
your own app; the desk places nothing:

- **Entry:** stop-limit, good for the next session only. Cancel it if the stock opens past the far end
  of the range, or if it is not filled that day.
- **Stop:** GTC, placed once the entry fills. **Targets:** half at 2R, half at 4R, limit, GTC.
- **Valid until:** the close of the last session of the hold; whatever is left is closed then.

Overnight limits: half the usual risk per trade, no position over 20% of the account, at most 3 swing
trades open, no stock that reports earnings inside the hold, no swing longs at all unless SPY's trend
is up (day trades may still take one long a day, at half size),
and every desk-wide stop (kill switch, drawdown halt, daily and weekly stops) still applies. A gap can
open past the stop; the paper grade exits at that open, so a loss can be more than 1R.

Each alert says **UNPROVEN** until its hold length and side has 30 graded paper trades. Swing ideas
keep their own record (the SWING RECORD in the weekly notes): graded over the whole hold, never counted
in the day-trade account, its alert budget or the 50-trade money gate.

## SEC catalysts

The desk has one SEC reader (`src/data/sec.ts`, free EDGAR data, needs `SEC_CONTACT_EMAIL`). Besides
the filings line on each alert, once each evening it reads the watch list and the stocks planned in the
last five days (at most 60) and keeps `data/catalysts.json`:

- **Insiders:** open-market buys and sales by officers, directors and big holders in the last 30 days,
  from the Form 4s' own transaction codes (P and S), shown as one line on the alert. Grants, option
  exercises and tax withholding are left out.
- **Estimated earnings:** the next report date from the company's past 8-K item 2.02 filings. When the
  Alpha Vantage calendar has nothing for a stock, the desk keeps it out within two days of that date.

## Feature freeze and the gap-review fixes

**Feature freeze.** From 2026-12-17, only fixes merge until the morning scan
has run on time (started before 9:30 New York, and finished) on 20 trading days. The
evening review shows the count; `freeze` in `config/desk.json` sets the start
and the number of days. While it is on, the nightly swarm pauses and the
weekly overseer sends fixes only.

**Exempt from the freeze** (the owner's decision, 2026-12-16, to get to real
money sooner): the broker bridge under `desk/broker` and the work that takes
it to real money: the account rules (10% of the account per trade, the 20%
half-size step and the 25% pause, the day-trade and intraday-margin checks),
wash-sale tracking across brokers, and the Webull adapter with split routing.
Nothing else is exempt, and the exemption never loosens a limit.

- **Top-pick bracket.** The top pick's alert writes out its ticket to type
  into your broker before 7:30 AM MT: a stop-limit entry from the near end of
  the range to the far end, and one bracket per half with its own target and
  the shared stop. The same orders the paper engine grades and the IBKR bridge
  sends. It ends with "Cancel it if it opens above (a short: below) the far
  end", since the order can't see the open and the paper engine counts that as
  expired. Plans that enter at the open or on a pullback get no bracket. Text
  only.
- **Harsher paper costs.** Paper trades pay the lab's harsh costs, plus more
  for gaps of 3% or more and floats of 50M shares or less.
- **Your fills beside the paper ones.** `/scorecard` on Telegram counts your
  logged real trades beside the paper ones. Private. The money gate itself
  still counts paper tickets only.
- **Fewer tests.** At most 8 of your rules and 40 swarm rules are tested per
  30 days; every try counts in the luck filter.
- **Slower score.** The trade score refits after 60 trades (at most once a month), on the last 250,
  moving a quarter of the way each time. A refit is used only when a trial fit on the older trades ranks
  the newest quarter of them, which it never saw, better than the weights in use; otherwise the weights
  stay and the next try waits a month.
- **Alpha Vantage budget.** Calls are counted against 25 a day; float lookups
  stop with 5 left for the earnings calendar. Out of calls, the desk keeps
  the last calendar and SEC estimated dates and skips float edges.
- **Monthly report card.** Code-only vs AI-debated vs top pick vs SPY, on
  Telegram once a month and on the app's score page.

## The weekly overseer

`.github/workflows/overseer.yml` runs Claude ([claude-code-action](https://github.com/anthropics/claude-code-action))
on Sundays. It writes no memo (Helm's weekly memo is the one memo); it only looks for at most two
clear problems in the code and the public dashboard files and fixes each with a test. A second job, with
no AI in it and no write token, refuses any change outside the desk's code and docs or to the
paper-only guard and its test, then runs the guard and every test (the tests may be ones Claude wrote,
so they never run beside a token that can push). Only then does a third job, which runs nothing from
the patch, open a **draft** pull request for you to read and merge or close. The research scout's
section of the league page (outsiders' titles and abstracts) is left out of what Claude reads. A week with
nothing to fix opens none. Caps per run: $3 of API spend, 30 turns, and a 30-minute job time limit (at most about $13 a
month). It uses the same `ANTHROPIC_API_KEY`, and needs Settings > Actions > General > "Allow GitHub
Actions to create and approve pull requests".

## Run-health monitor

Each timed run (GitHub's schedule, or the desk's clock) pings the `HEALTHCHECKS_PING_URL` secret (a free
Healthchecks.io check) when it ends: the plain URL after a good run, `/fail` after a failed one.
Healthchecks then alerts you on its own when a run fails or when runs stop coming, even if GitHub never
starts them. Set the check's period to 1 day and its grace to 2 hours.

One daily check can stay green on the crypto run alone while every morning scan is lost. Two more
checks, both optional, close that gap:

- `HEALTHCHECK_URL_SCAN`: pinged only by the morning scan. In Healthchecks, use the cron schedule
  `0 5 * * 1-5`, time zone America/Denver, grace 2 hours: if no scan has reported by 7:00 AM MT on a
  weekday, you hear about it.
- `HEALTHCHECK_URL_REVIEW`: pinged only by the after-close review. Schedule `0 14 * * 1-5`, time zone
  America/Denver, grace 3 hours: an alarm by 5:00 PM MT.

The schedule time is set before the first run of the day on purpose: Healthchecks waits for a ping after
that time, and the desk runs each of these twice a day (once per season's slot).

Each gets `/fail` when its run fails, or when it started too late to send ideas. Add them as repository
secrets (Settings > Secrets and variables > Actions). Leave them out and nothing changes.

## Top-pick edges, event days and the opening check

All five upgrades use free data the desk already pulls (Alpaca and Alpha Vantage). None of them places an order.

- **Edges for the top pick.** The morning list's top pick leans toward stocks with a **small float**
  (50M shares or fewer, from Alpha Vantage's company overview, cached for 30 days), **fresh news** in the
  last day (Alpaca's free news feed) and **heavy volume** (twice the 20-day average). On a **strong day**,
  a long in one of the three leading sectors also gets an edge. Each edge adds half a point to the ranking,
  and the morning list names the edges under the top pick. Without an Alpha Vantage key, the float and
  sector edges are left out.
- **Sectors.** The morning list ranks the 11 sector ETFs (XLK, XLV, XLF and the rest) by their 5-day
  move and counts how many sit above their 20-day average. It's a strong day when SPY is above its own
  average and at least 60% of the sectors are above theirs.
- **Event days.** On Fed decision, CPI and jobs-report days the Risk Desk halves new paper trades, and
  the morning list says so. To change that, set `econGuard` in `config/desk.json`, for example
  `{"fomc": "skip", "cpi": "halve", "jobs": "off"}`. `skip` turns down new day trades that day, and swing
  trades still go through. The 2027 dates come from the Fed and the Bureau of Labor Statistics and are
  stored in `src/data/econ.ts`, so no FRED key is needed. The run log warns 45 days before the dates run
  out.
- **Wash-sale warning.** A new BUY alert on a stock you logged a losing exit on in the last 30 days
  carries a warning line. It reads only the fills you reply with on Telegram, and the warning goes to
  Telegram only.
- **Opening check.** Between 7:15 and 7:29 AM MT (9:15 to 9:29 New York), the first intraday or
  `telegram check` run sends one message on the day's top pick: **still good**, **skip** or **no read**.
  It looks at the pre-market price against the entry, stop and target (more than halfway to the target
  counts as chasing), SPY's pre-market move (1% against the trade means skip), the pre-market VWAP and
  pre-market volume. True opening-imbalance data isn't in Alpaca's free feed, so the check doesn't use
  it. The free pre-market prices run about 15 minutes behind, and the message says as of when. In winter,
  the 7:18 AM MT intraday run sends it. While daylight saving time is on (mid-March to early November), a
  7:18 AM MT intraday run sends it too (`18 13 * * 1-5` in `.github/workflows/desk.yml`). If no run gets
  there in time, nothing is sent after the open, and the run log says the check was missed.

## Exit cues, the scorecard and two tests

- **Exit cues.** For each idea you tapped **Paper trade it** on, every intraday run (market hours only)
  checks the live price and sends one Telegram line when:
  - it reaches target 1: sell half and keep the plan's stop on the rest;
  - it reaches the stop: get out;
  - a multi-day trade whose rule has its own `breakEvenR` gets there: move the stop to the entry from the
    next session;
  - a day trade is 15 minutes from its out-by time: get out of what's left.

  These are the steps the paper engine grades, so following them gives the graded result. Each cue goes
  once. The cues say "if you're in", because the desk doesn't know your fills. Prices are the free IEX
  feed, so a cue can lag a fast move. Nothing is placed for you.

- **Pre-market trigger.** The opening check on the top pick names a trigger: buy only above the pre-market
  high (a short: only below the pre-market low).
- **End-of-day scorecard.** The evening results message opens with one block: the day's alerts filled,
  won, win rate and total R; the same for the ideas you took; and the best and worst trade.
- **Wait-for-8:05 test.** Each graded day trade is graded again from the minute bars with no entry
  before 8:05 AM MT (10:05 New York). The evening results show both running totals once there are 5
  trades, and call a leader after 30. It's shadow only and changes nothing. Both copies are graded on
  the same minute bars: the current start from the alert for intraday ideas, from the open for the
  morning list.
- **Gap-and-go lab test.** After each full lab retest (once a quarter), a gap-up setup from a trading video is graded minute
  by minute on the last two years of the lab's stocks (up to 150 gap days). The setup:
  - the stock gaps up 3% or more above the 200-day average;
  - it breaks the pre-market high while the day's volume runs at twice its normal pace;
  - the stop is 1% under the day's low so far;
  - half comes off at +1R, the stop on the rest moves to the entry, and the rest is out by 1:45 PM MT.

  Slippage is 30 bps a side. It survives only with 30 trades or more and a luck-filter floor above zero.
  The video claimed a 64% backtest win rate. The test is lab only: live use needs real-time pre-market
  data the desk doesn't have, so it never sends an idea. It needs the Alpaca keys.

## The intraday scan and moonshots

- **Intraday** (`npm run desk -- intraday`, every 15 minutes in Actions). From 15 minutes after the open
  to 30 minutes before the out-by time (7:45 AM to 1:15 PM MT), on trading days only, it adds today's bar
  so far (Alpaca's free snapshot, IEX prices) to each stock's daily bars and runs the champion rules
  again. A rule that fires now plans an entry past today's high (or low) so far, for the rest of today.
  Each stock and rule gets one idea a day at most, ideas the morning already made are skipped, and the
  Risk Desk's daily budget of 5 alerts is shared with the morning (intraday ideas may use at most 2 of
  it, and before the open they leave the morning plans one of the 2 day-trade places), so the phone hears
  only about new ideas. It needs `ALPACA_API_KEY_ID` and `ALPACA_API_SECRET_KEY`; without them it only logs taps. An
  intraday idea's paper ticket counts only minutes from its alert on. Intraday ideas keep their own
  record, outside the money gate, until they show one: the backtests never tested mid-session entries.
- **Pre-market** (the same command, from 2:30 AM MT to the open). Before the bell it rolls Alpaca's
  5-minute pre-market bars into today's bar so far and runs the same rules. The bars come from the
  consolidated SIP feed, 16 minutes delayed (the free plan allows SIP data older than 15 minutes, and
  it covers pre-market from 2:00 AM MT); if the plan refuses that, it falls back to the free IEX feed,
  whose pre-market starts later. Its alerts say PRE-MARKET IDEA, are for the regular session only, and
  are skipped if the stock opens past the range. Pre-market prices are thin: few trades, wide spreads,
  and a gap can fade at the bell. A moonshot needs a volume surge, which pre-market volume rarely
  shows, so moonshots mostly come after the open. After 1:15 PM MT the runs only log taps: every trade
  is out by 1:45, so a new idea that late has no room to work.
- **Morning list** (`intraday.digestAt`, 6:00 AM MT). Nothing pings overnight. Alerts made before 6:00
  (pre-market runs, and in winter the 5:08 AM scan) are held, with their paper tickets
  already made, and the first run after 6:00 (normally the 6:08 morning scan) sends one MORNING LIST
  message naming every idea that passed all checks, then each idea's own alert with its order ticket
  and buttons, the morning scan's ideas included. Each idea keeps its own message so a tap stays tied
  to it. If nothing passed, the list says so. After that, new ideas are sent as they come.
  **Top pick** (`src/flow/topPick.ts`): of the ideas on the list, the one with the highest trade score
  leads it as TOP PICK TODAY, with its entry, target and stop, for a same-day hold (in near the open,
  out by the usual 1:45 PM MT). Its alert goes out first, with a gold TOP PICK badge on the card, and the
  app's Today screen shows it first with the same badge. Only morning plans and intraday ideas on stocks
  can be the top pick, never a moonshot, crypto or futures idea. It adds no trade and no risk: it only
  ranks ideas that already passed every check. It keeps its own record and says "unproven" until 20
  top picks have been graded.
  The list also carries the market, from data the desk already has: SPY and QQQ pre-market against
  the prior close, the market mood, the watch list's biggest pre-market moves (1% or more), today's
  earnings on the watch list and in the ideas, and the swing trades still open.
- **Moonshots** (Mo, `src/agents/moonshot.ts`, in each morning scan). Mo reads which stocks Reddit is
  talking about (ApeWisdom's free API: mentions across r/wallstreetbets, r/stocks and others, and how
  fast they are rising) and which are heavily sold short (FINRA's free twice-monthly short-interest
  file: days to cover), and ranks a short list of up to 12 names. A name becomes an idea only on a trend
  breakout with volume at least 1.5 times its 20-day average. Moonshots are long only, risk 0.25% of the
  account (half a normal alert), have their own budget of 1 alert a day, and never count toward the
  money gate. Their alerts say HIGH RISK at the top. The intraday scan checks Mo's list too.
- **Settings.** `intraday` and `moonshot` in `config/desk.json`; remove either to switch it off, or
  remove `intraday.preMarketStart` to stop the pre-market scans, or `intraday.digestAt` to send
  every alert as it comes.

## Scanning the whole market, and crypto

- **All liquid US stocks** (`universe` in `config/desk.json`). Once a New York day the desk reads Nasdaq
  Trader's free directory of every US-listed stock and ETF (no warrants, units, rights, preferreds or
  test issues, and no tickers with a dot such as BRK.B), checks the rest (over 11,000 names) against Alpaca's
  free daily prices, keeps those at the Risk Desk's floors ($5 or more, 1 million shares a day on
  average over 20 sessions), and scans the `maxSymbols` most traded in dollars (1,500), plus the watch
  list. The list is kept in the ledger for the day, so the 15-minute scans reuse it; if the directory
  can't be read, the last good list stands in. Daily prices come from Alpaca in batches of 200 symbols
  a call (`src/data/alpacaDaily.ts`), with Tauric for anything Alpaca can't answer. It needs the free
  Alpaca data keys; without them the desk scans the watch list as before. The daily alert budget is
  unchanged, so a wider scan means the strongest setups across the market go first, not more alerts.
- **Crypto** (`crypto` in `config/desk.json`, `npm run desk -- crypto`). Every day just after midnight
  UTC, the champion recipes run on the listed pairs' finished UTC days (Alpaca's free crypto prices).
  Up to `maxPerDay` ideas (2) go to your phone as plain text, sized in fractions at
  `riskPerTradePct` (0.25%) of the paper account, for the next UTC day. They are graded on that day's
  bar like a day trade and keep their own record: no paper ticket, outside the money gate, and their
  P&L never touches the stock account or its stops. The $5 price and 1,000,000-share volume floors
  don't apply to pairs: coins trade in fractions, and a day's volume is counted in coins (about 6 BTC).
  A floor in dollars applies instead: over the last 20 days a pair must trade at least 4 times the
  largest position the desk could size ($50,000 a day on the $50,000 account). Thinner pairs get no idea.
  Paper only; the desk can't order crypto anywhere.
- **Futures and commodities** (`futures` in `config/desk.json`, `npm run desk -- futures`). The free
  data plans have no futures prices, so liquid ETFs stand in for them: GLD for gold futures, USO for
  crude, UNG for natural gas, TLT, IEF and SHY for Treasury futures, UUP for the dollar index, VIXY for
  VIX futures, and others; every alert names the market it stands in for. Weekdays after the close,
  the champion recipes run on them; up to `maxPerDay` ideas (2) go to your phone as plain text, in
  whole shares at `riskPerTradePct` (0.25%), for the next session. Like crypto they keep their own
  record, outside the stock account and the money gate, and the stand-ins are left out of the
  all-stocks scan so no idea is counted twice. A stand-in must trade at least $5M a day (the stock
  floor in dollars: $5 x 1,000,000 shares), not 1,000,000 shares; thin ones such as SOYB and UGA
  still fall under it and get no ideas.
- **Free limits.** About 50 runs a weekday, a minute or two each; the ones outside the desk's times
  stop in seconds. Actions minutes are free for
  a public repository. GitHub can start scheduled runs late, or skip one when it is busy.

## Tests

```bash
npm run test:desk
cd desk && python -m pytest -q quant/tests   # the quant desk (pip install -r quant/requirements.txt)
```

## Build plan

| Step    | Agent or part                                                                          | State |
| ------- | -------------------------------------------------------------------------------------- | ----- |
| 0       | Foundation: ledger, recipes, trial ledger, Risk Desk, paper-only guard                 | done  |
| 1       | Rico v0: morning scan, blueprint-format alerts, paper journal                          | done  |
| 2       | Phone alerts: Telegram bot with Paper trade it, Pass and Kill switch                   | done  |
| 2b      | Chart cards, public dashboard, paper tickets and engine, money gate score              | done  |
| 2c      | Holiday calendar, encrypted ledger backup, workflow keep-alive                         | done  |
| 2d      | The briefing routine's open-anchored rule as a graded challenger                       | done  |
| 3       | Theo: walk-forward tests and random-entry baseline (sealed vault to come)              | done  |
| 4       | Alpaca minute bars for paper fills (done); Rico v1 intraday setups                     | part  |
| 5 to 11 | Dex, Hank v0 (SPY regime, done), Sam, Ivan v0 (case against, done), Marcus, Coach, Zoe |       |

This is research and education, not financial advice.
