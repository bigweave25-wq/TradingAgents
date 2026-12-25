# AI Team Playbook

This file lives in the trading desk's GitHub repo. Every AI that works on this project reads it first, so each one knows its job, how to hand off work, and how to keep costs down.

Owner: Ryan (beginner trader, not a developer). Keep everything in plain language.

---

## 1. Who does what

| Role              | Who            | Job                                                                                                               | Never does                                                           |
| ----------------- | -------------- | ----------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| Owner             | Ryan           | Approves rule changes, real-money decisions, and anything hard to undo                                            | Writes code by hand                                                  |
| Builder and brain | Claude         | Writes and fixes code, runs the 10-agent desk, makes trade decisions, does deep analysis and the weekly review    | Places real trades without Ryan's approval                           |
| Scout and checker | Grok           | Real-time news and X sentiment, hype detection, blind second opinion on trades, reviews Claude's code changes     | Writes the main code, makes final trade calls, touches the brokerage |
| Robot             | GitHub Actions | Runs everything on schedule, runs the free checks, passes messages between Claude and Grok, sends Telegram alerts | Makes judgment calls                                                 |

Rule of thumb: Claude builds, Grok checks, code verifies, Ryan approves.

**Claude leads, Grok advises** (Ryan, 2026-12-18). Grok's reviews, handoffs and plans are suggestions. Claude adopts a suggestion when it is logical and makes the project better, and says plainly why when it does not. Grok cannot override Claude's decisions. Claude still asks Ryan before rule changes, anything involving real money, and anything hard to undo.

---

## 2. Cost rules (spend AI credits only where judgment is needed)

1. **Free checks first.** Anything a plain script can check, a script checks. No AI. This includes prices, math, stop-loss and target levels, position size limits, max trades per day, market hours, and earnings dates.
2. **Cheap model for volume, strong model for decisions.** Grok does the constant scanning in short, structured bursts. Claude reasons only when there is a real trade candidate.
3. **Escalate only when needed.** Most signals die at the free-check step. A trade reaches the second opinion only if it passes the rules. Ryan hears about it only if there's an OBJECT, a trade, or something urgent.
4. **Send only what changed.** Code reviews look at the diff (the changed lines), not the whole repo. Market reports send only new items since the last report.
5. **Batch, don't stream.** Sentiment runs on a schedule (pre-market, then hourly during market hours), not on every post.
6. **Short outputs.** Every handoff uses the JSON formats below. No essays.
7. **Budget cap.** The cap is **$50 a day** across all TradingAgents AI workflows together, by UTC day. It is TradingAgents' half of a **$100-a-day combined cap** shared 50/50 with `betting-desk`: $50 a day here + $50 a day in betting-desk = $100 a day in all (lowered from $100 a day for TradingAgents alone, which Ryan set on 2026-12-17). Before calling an AI, each workflow checks the day's spend with `scripts/ai-spend.ts`, and after, it logs what it spent on the `ai-spend` branch. The desk's own $20-a-day cap is always counted in full, so other workflows can never use the desk's share. A run that would pass $50 skips its AI call, the first one that day sends a Telegram alert, and everything starts again at midnight UTC. To change the cap, change `DAILY_CAP_USD` in that script.

---

## 3. The trade pipeline

```
Grok scan (cheap, scheduled)
   -> Free checks (script: rules, limits, calendar, price sanity)
   -> Claude desk proposes a trade
   -> Grok STEP A: blind take (ticker, side, hold time only)
   -> Grok STEP B: full review (sees Claude's reasoning)
   -> AGREE / CAUTION: desk decides
   -> OBJECT: trade held, Telegram alert to Ryan
   -> Logged to /logs for the weekly review
```

Grok's signals are one input, never a trigger on their own.

---

## 4. The code pipeline (GitHub)

1. Claude makes code changes on a branch and opens a pull request (PR) with a plain-language summary at the top. It pushes only through the gate, `npm run -s gate -- --push` (`scripts/gate.ts`), which runs typecheck, lint and the desk tests and pushes the branch only when all of them pass. The gate prints `PASS` or just the errors. `.claude/settings.json` blocks `git push` itself in Claude Code.
2. GitHub Actions run the free checks on every PR: lint, typecheck and build (`build.yml`), and the desk, IBKR bridge, quant, intraday and research tests (`tests.yml`). The tests replay the backtest code on made-up bars, so they need no keys and cost nothing. One of them, the backtest snapshot check (`desk/test/backtestSnapshot.test.ts`), replays every recipe with the real desk settings over a fixed made-up price snapshot and fails if any result moved; a deliberate change refreshes `desk/test/snapshot/backtest.json` in the same PR, so the diff shows what moved. No real price data is ever committed: the repo is public and the data is licensed.
3. A GitHub Action (`grok-review.yml`) sends **only the diff** to Grok for review and posts Grok's answer as one PR comment, updated on every push. It uses the `XAI_API_KEY` secret and runs its own code from main, never from the PR. Grok replies with:
   - `APPROVE`, `QUESTIONS`, or `CHANGES NEEDED`
   - the top 3 issues at most, each with the file and line
   - anything that could lose money, place a wrong order, or leak an API key (always flagged first)
4. A second GitHub Action (`risk-flag.yml`, free) names every limit, setting, timer and safety check that the PR changes, and the limits a brand-new file brings, in one PR comment, so the owner sees it before merging. It runs its own code from main, never from the PR, and blocks nothing. It can't see a number written inside a function, or a new one in a code file that was already there, so no comment doesn't prove a change is harmless.
5. If Grok says `CHANGES NEEDED`, the review goes back to Claude, who fixes it or explains why not.
6. If Claude and Grok disagree, Claude decides and writes down why in the PR. Claude asks Ryan only when the point is a rule change, real money, something hard to undo, or Claude is genuinely unsure. No endless back and forth.
7. Ryan merges. Nothing reaches the live desk without his merge.

---

## 5. Data double-checks (mostly free)

- **Not built yet:** a script that checks every price the desk acts on against a second data source, and holds the trade if they differ by more than a set amount. Until it is built, no price is compared with a second source.
- Any claim from X or the news that drives a trade needs a source link. Grok rates it `CONFIRMED`, `UNCONFIRMED`, or `LIKELY HYPE`.
- Claude never invents numbers. If data is missing, it says so and holds.

---

## 6. Handoff format

Every AI ends a task with a handoff note saved in `/handoffs/` with a date and time in the file name. When working in a chat instead, it ends its reply with the same block so Ryan can copy it. Claude and Grok use the same block.

**Check the state first.** Before suggesting or starting anything, look at what already exists: the main branch, open pull requests, the newest notes in `/handoffs/` and the latest `grok-weekly` issue. If the work is done or underway, say so instead of asking for it again. Write what you checked on the `State checked` line.

```
HANDOFF
From: Claude | Grok
Task: one line
Status: DONE | NEEDS REVIEW | BLOCKED
State checked: what is already merged or open that this builds on
What I did: 2-3 plain sentences
What I'm unsure about: list, or "nothing"
NEXT STEP:
  Give this to: Claude | Grok | Ryan
  Copy-paste this: "<the exact prompt for the next AI>"
```

The `State checked` line and the NEXT STEP block are required. Ryan should never have to figure out who goes next or what to say, and should never be handed a step that is already done. A handoff without a `State checked` line is treated as possibly out of date: Claude checks it against the repo before acting on it.

---

## 7. Disagreements

- Disagreement is useful. Neither AI should agree just to agree.
- Grok gives its blind take before seeing Claude's reasoning.
- When they disagree, Claude makes the call (section 1) and records Grok's view, so the scorecard below can check who was right.
- Ryan passes Grok's handoff notes to Claude. Claude checks them against the repo's current state, uses what helps and drops what is out of date or would break the hard limits.
- **The weekly loop:** every Saturday Grok reads the desk's public weekly results and opens a `grok-weekly` issue: what worked, what didn't, what may be luck, and at most 3 ideas with how to test each (`grok-weekly.yml`). On Sunday the weekly overseer (Claude) answers each idea on that issue (ADOPT, REJECT or NEEDS RYAN, with the reason) and closes it; any fix comes as its draft PR. Ryan can reply on the issue at any time. Accepted ideas are tested on past data or in shadow before anything is switched on.
- **The disagreement log:** each disagreement becomes a GitHub issue labeled `disagreement` (`scripts/disagreements.ts`): the topic (strategy, risk, data, code or process), Grok's view, Claude's view and decision, the evidence, how to tell later who was right, and a date to look again (7 to 120 days out, late enough for about 30 graded trades). The Sunday overseer writes them when it rejects a Grok idea. When the date comes, it checks the results and closes the issue with `right:grok`, `right:claude`, `right:both` or `right:neither`, and the reason; if the sample is still too small, the issue stays open. Ryan can comment or change the label at any time.
- **The scorecard** (`scripts/scorecard.ts`) counts those labels by topic: how often Grok was right, Claude was right, both or neither. Each topic gets a weight, built from the disagreements one side won, with one win added to each side so a single result can't swing it. A topic shows no lean until it has 5 such results. It goes into Grok's Saturday prompt, at the foot of the weekly issue, and into Claude's Sunday review: where it leans toward Grok on a topic, Claude weighs Grok's ideas there more seriously and says so. Claude still decides. Reporting only: it changes no setting.

---

## 8. Hard limits

- Paper trading only until Ryan says otherwise in writing in this file.
- No AI moves money, changes brokerage settings, or merges code to the live desk.
- API keys live only in GitHub Secrets, never in code, chats, or handoff notes.
- Only Ryan changes a limit (risk, alerts, AI spending, the 50-trade gate, the freeze, the off switches). Tests hold each one at its number: `desk/test/limits.test.ts` and `desk/broker/tests/test_limits.py`. When he changes one, change the number there in the same PR.
- No AI edits `.github/workflows/desk.yml`. Ryan changes it from his own account, because GitHub's timers for the desk depend on it.
- `.claude/settings.json` blocks both in Claude Code: the order tools of Alpaca, Webull and Interactive Brokers, and edits to `desk.yml`. A test (`desk/test/workflows.test.ts`) fails if a block is removed.

---

## 9. Future projects

Copy this file into any new project's repo and change section 1 and section 3. The rest stays the same: free checks first, Claude builds, Grok checks, one handoff block at the end, Ryan approves.
