#!/usr/bin/env node

import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import { chiefHealth, healthLine, noteDataOutage, sendWarnings } from "./agents/chief.ts";
import { lastMoonshots, moonshotRecipe, scoutMoonshots } from "./agents/moonshot.ts";
import { QUANT_SUMMARY_KEY, type QuantSummary, quantWeekly } from "./agents/quinn.ts";
import { writeRule } from "./agents/ruleWriter.ts";
import { lastScout, type ScoutLead, scout, scoutText } from "./agents/scout.ts";
import {
  AiDesk,
  aiSettings,
  estimateMonthly,
  monthSpend,
  ownerOf,
  SEAT_NAMES,
  SEATS,
  SPECIALISTS,
  type Specialist,
} from "./agents/seats.ts";
import { draftRules } from "./agents/swarm.ts";
import {
  type Briefs,
  bookNote,
  chiefMemo,
  type DebateIdea,
  debate,
  recapNote,
  voteLine,
} from "./agents/team.ts";
import { spottedIntraday } from "./core/buckets.ts";
import { outByFor, wallClock, zonedInstant } from "./core/calendar.ts";
import { clockLabel, completedBars, dayLabel, newYorkNow } from "./core/clock.ts";
import { ConfigError, DESK_ROOT, loadConfig, loadRecipes } from "./core/config.ts";
import { isRealFill, Ledger, type ProposalRow, type TicketRow } from "./core/db.ts";
import { dataFetch, dataStall, earningsFetch } from "./core/guard.ts";
import { fmtMoney, fmtR, printSummary, table } from "./core/report.ts";
import type { Alert, Bar, DeskConfig, Outcome, Proposal, Recipe } from "./core/types.ts";
import {
  type AlpacaKeys,
  alpacaDayMinutes,
  alpacaKeys,
  alpacaMinutes,
  alpacaPreMarket,
  alpacaSnapshots,
  type MinuteBarsProvider,
  patient,
  remembered,
} from "./data/alpaca.ts";
import { alpacaDaily, type BatchDailyBars, historyStart, withFallback } from "./data/alpacaDaily.ts";
import { avBudgetNote, budgeted } from "./data/avBudget.ts";
import { insiderLine, loadCatalysts, refreshCatalysts } from "./data/catalysts.ts";
import { refreshEarnings, reportsOn } from "./data/earnings.ts";
import { econCoverageNote, econDay, econLine } from "./data/econ.ts";
import { type DailyBarsProvider, DataError } from "./data/provider.ts";
import { recentFilings, savedSector, secGetter, sectorOf } from "./data/sec.ts";
import { tauric } from "./data/tauric.ts";
import { scanSymbols } from "./data/universe.ts";
import { customRecipe } from "./engine/customRule.ts";
import { libraryRecipes } from "./engine/library.ts";
import { likelyRange } from "./engine/range.ts";
import { runSetup } from "./engine/setups.ts";
import type { TicketResult } from "./exec/adapter.ts";
import {
  type GateScore,
  gateScore,
  type SettleResult,
  saveGateVerdicts,
  settleTickets,
} from "./exec/engine.ts";
import type { PaperAdapter } from "./exec/paper.ts";
import { harshPaperAdapter } from "./exec/paperCosts.ts";
import { buildTicket } from "./exec/ticket.ts";
import { cryptoScan, futuresScan, type SideResult } from "./flow/crypto.ts";
import { dayScorecard } from "./flow/dayScore.ts";
import {
  allVotes,
  deskVotesText,
  saveVotes,
  takeDebateSlot,
  voteRecord,
  voteRecordLine,
  weightLines,
} from "./flow/debate.ts";
import {
  digestText,
  type MorningContext,
  morningContextLines,
  morningDelivery,
  morningListSent,
  sendMorningList,
} from "./flow/digest.ts";
import {
  type Edges,
  edgesOf,
  freshNewsCount,
  overviewOf,
  SECTOR_ETFS,
  type SectorBoard,
  sectorBoard,
  sectorLine,
} from "./flow/edges.ts";
import { sendCues, type Taken, tradesOn } from "./flow/exitCues.ts";
import { freezeLine, freezeStatus } from "./flow/freeze.ts";
import { intradayScan } from "./flow/intraday.ts";
import { morningScan } from "./flow/morning.ts";
import { openingCheck } from "./flow/openCheck.ts";
import { holdBoard, holdBoardText, panelLine } from "./flow/panel.ts";
import { PROBATION, probations } from "./flow/probation.ts";
import { MIN_GRADED, recipeRecord } from "./flow/record.ts";
import { holdsOf, review } from "./flow/review.ts";
import { REVIEW_DAYS } from "./flow/reviewDays.ts";
import {
  nextRuleNum,
  noteSwarmTried,
  noteTest,
  passedRuleRecipes,
  queuedRules,
  queueRule,
  saveRule,
  swarmTried,
  type TriedRule,
  takeQueuedRule,
  testsLeft,
} from "./flow/rules.ts";
import { adoptWeightsIfDue, scorecardLines, weightsFor } from "./flow/scorecards.ts";
import {
  currentWeights,
  preFor,
  previewPre,
  refitIfDue,
  refitLine,
  reviewLink,
  reviewNote,
  scoreGraded,
  scoreIsRough,
  unsentReviews,
} from "./flow/scoring.ts";
import { isBenched, KILL_DRAWDOWN_R, REVIEW_WINDOW, selfReviewLine } from "./flow/selfReview.ts";
import { deskState, killSwitchOn, phoneStop, resumeDesk } from "./flow/state.ts";
import { runStockChecks } from "./flow/stockChecks.ts";
import { swingAlerted, swingRecord, swingRecordText, swingScan, swingsHeld } from "./flow/swing.ts";
import { isEligible, pickTop, saveTopPick, topPickLines, topPicks, topRecord } from "./flow/topPick.ts";
import {
  claimSlot,
  heldLateNote,
  holdLateNote,
  lateRefusal,
  readTrigger,
  releaseSlot,
  SLOTTED,
  sameDaySlot,
  type Trigger,
  triggerLine,
} from "./flow/trigger.ts";
import {
  dropTightStops,
  missedWaits,
  openR,
  saveMissedWaits,
  saveWait,
  waitLine,
  waitR,
  waitRecord,
} from "./flow/waitOpen.ts";
import { washSaleHit, washSaleLine } from "./flow/washSale.ts";
import { isQuietTime, quietPings, takeQuietPings } from "./flow/watchList.ts";
import { autopsy, autopsyLine } from "./lab/autopsy.ts";
import { backtest, loadSeries, shiftDays } from "./lab/backtest.ts";
import { benchmarkGraded, benchmarks, benchText } from "./lab/benchmarks.ts";
import { councilBoard, councilBoardText, councilWeekly, formCouncil, loadCouncil } from "./lab/council.ts";
import { dialTest } from "./lab/dialTest.ts";
import { diagnose, diagnoses, doctorSymbols, saveDiagnosis } from "./lab/doctor.ts";
import { forwardRound } from "./lab/experiments.ts";
import { gapGoText, runGapGo } from "./lab/gapGo.ts";
import {
  candidateLine,
  LAB,
  type LabGroup,
  labDue,
  labSummary,
  lastLab,
  runLab,
  saveLab,
} from "./lab/lab.ts";
import { labGroups } from "./lab/labData.ts";
import {
  type Course,
  LEAGUE,
  type LeagueChange,
  lastLeagueTable,
  leagueChanges,
  leagueLine,
  leagueRecipes,
  runLeague,
} from "./lab/league.ts";
import { gateOn, updateGate } from "./lab/moodGate.ts";
import { trackerRound } from "./lab/qqqTrackers.ts";
import { testRule } from "./lab/ruleTest.ts";
import { safeScoreboard, scoreboardOn } from "./lab/scoreboardRound.ts";
import { summarize } from "./lab/stats.ts";
import { walkForwardReport } from "./lab/walkforward.ts";
import { AUTO_TAKE_LINE, autoTakeOn, takenOnPaper } from "./notify/autoTake.ts";
import {
  type ButtonDesk,
  type Fancy,
  handleUpdates,
  readTaps,
  sendAlert,
  sendAlerts,
  TEST_ALERT_ID,
  tapFailures,
} from "./notify/buttons.ts";
import { alertCard, type CardInput, cardPng, followPng } from "./notify/card.ts";
import { alertCaption, type CardTicket, followCaption, html, linkRow } from "./notify/fancy.ts";
import { Outbox } from "./notify/outbox.ts";
import { appUrl, cardLink, followUp, plainAlert, plainLine, scoreRank } from "./notify/plain.ts";
import { answerTapsQuickly } from "./notify/quickTaps.ts";
import { phoneSetupMissing, SendLog } from "./notify/sendLog.ts";
import { TEST_ALERT, Telegram, telegramChatId, telegramToken, tellChatIds } from "./notify/telegram.ts";
import { appFeed, writeAppSite } from "./report/app.ts";
import { buildDashboard } from "./report/dashboard.ts";
import { deskFeed } from "./report/feed.ts";
import { journalFeed } from "./report/journal.ts";
import { leagueHtml, loadChangelog } from "./report/league.ts";
// The AI stock desk (blueprint.md, part 1): alerts with entry, stop and target, a paper journal, and a
// lab. The desk itself never places orders; the IBKR bridge (desk/broker) is a separate program.
import { learnedLines, learningLog, logLearning, waitingLines } from "./report/learningLog.ts";
import { lessonsHtml, loadLessons } from "./report/lessons.ts";
import {
  lastMonth,
  type MonthCard,
  markMonthCardSent,
  monthCard,
  monthCardSent,
  monthCardText,
} from "./report/monthCard.ts";
import { moodReport, moodReportLines } from "./report/moods.ts";
import { scoreboardFailedLines, scoreboardFeed, scoreboardLines } from "./report/scoreboard.ts";
import type { Review } from "./report/tradeScore.ts";
import { backfillMoods, moodHistoryStart, moodLine, moodToday, moodWords } from "./risk/mood.ts";
import { regimeLine, regimeOn } from "./risk/regime.ts";
import { deskStop, stopTooTight } from "./risk/riskDesk.ts";

const USAGE = `Usage: npm run desk -- <command> [options]

Each morning:
  scan        grade finished ideas, then scan the watch list and Mo's moonshot list, and send the alerts
During the session:
  intraday    scan again on today's prices so far and send only new ideas (needs Alpaca's free data keys)
Every day, after midnight UTC:
  crypto      grade finished ideas, then scan the crypto pairs (own record, outside the stock account)
After the close:
  futures     futures and commodities through ETF stand-ins (own record, outside the stock account)
Paper journal:
  review      grade logged ideas whose session has finished
  journal     every alert and idea with its outcome, and the scoreboard
  status      the paper account, today's limits and the kill switch
  team        the ten AI seats: on or off, this month's spend and the cost estimate
  answers     what each AI seat was asked and said (--days, default 10); only on your own computer,
              because GitHub's logs for this repo are public
  tickets     every paper ticket, its fill and P&L, and the money gate's score
Lab:
  recipes     the playbooks: champions (send alerts), challengers (shadow), retired
  backtest    replay recipes over past prices and record each run in the trial ledger
  dial-test   replay the three-step trend dial against the live two-step one (--years, --from)
  walkforward pick on a training window, grade on the months after, and compare with random entries
  lab         the strategy lab: every library rule, long and short, through harsh costs and the luck
              filter; the survivors become the council (quarterly, or now with --force)
  replay <id> rerun an idea from the exact bars and recipe saved with it, and check the plan matches
  scoreboard  rank every strategy by how much evidence it has, in shadow: prints the weekly block and
              saves the table (it never changes a size, alert or ticket)
Phone alerts (Telegram):
  telegram chat-id   find your chat ID: message your bot first, then run this
                     (--send: the bot sends it to you in Telegram instead of printing it)
  telegram test      send a test alert, with buttons, to TELEGRAM_CHAT_ID
  telegram listen    keep running to log your Paper trade it, Pass and Kill switch taps
  telegram check     log the taps waiting now, once (for a schedule instead of listen)
  telegram quick     answer taps within seconds for --minutes (default 350) without logging them;
                     the desk's next run logs them (the "Tap answers" workflow runs this)
                     --kill-flag <file>: at the first Kill tap or /kill, write <file> and stop, so
                     the workflow can hand it to the IBKR bridge; --kill-seen <file> lists the Kills
                     handed on already (one per line), and each new one is added to it
Dashboard:
  dashboard   write the public dashboard page (--out <dir>, default desk/data/site)
Safety:
  kill        kill switch: stop all alerts until "resume"
  resume      clear the kill switch (also from the Run workflow menu, or /resume on Telegram)
              --halt: also clear the drawdown halt, by hand after a review

Options:
  --db <file>          ledger (default desk/data/desk.db)
  --days <n>           journal: last n sessions (default 10)
  --recipe <name>      backtest: one recipe (default: all champions and challengers)
  --years <n>          backtest: years of history (default 3)
  --from, --to <date>  backtest: a window instead of --years
  --symbols <A,B>      backtest: other symbols than the watch list
  --trades <file.csv>  backtest: write every graded trade
  --train <months>     walkforward: training window (default 12)
  --test <months>      walkforward: test window after it (default 3)
  --runs <n>           walkforward: random-entry baseline runs (default 200)

Needs TAURIC_API_KEY; phone alerts need TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID. Optional:
ALPACA_API_KEY_ID and ALPACA_API_SECRET_KEY (free market data: minute-bar paper fills) and ANTHROPIC_API_KEY
(the case against each alert). The desk only reads market data; it has no way to place an order.`;

/** Every phone message this run sends, counted: a failed one turns the run red at the end. */
const phone = new SendLog();

async function main(): Promise<number> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      db: { type: "string" },
      days: { type: "string" },
      recipe: { type: "string" },
      years: { type: "string" },
      from: { type: "string" },
      to: { type: "string" },
      symbols: { type: "string" },
      trades: { type: "string" },
      train: { type: "string" },
      test: { type: "string" },
      runs: { type: "string" },
      out: { type: "string" },
      send: { type: "boolean" },
      force: { type: "boolean" },
      halt: { type: "boolean" },
      minutes: { type: "string" },
      "kill-flag": { type: "string" },
      "kill-seen": { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });
  const command = positionals[0];
  if (values.help || !command) {
    console.log(USAGE);
    return command || values.help ? 0 : 2;
  }
  if (command === "telegram" && positionals[1] === "chat-id")
    return telegramChatIdCommand(values.send ?? false);
  if (command === "telegram" && positionals[1] === "quick")
    return quickTaps(values.minutes, values["kill-flag"], values["kill-seen"]);
  // On GitHub Actions a scan that can't reach the phone must fail, not run green and silent.
  const unset = phoneSetupMissing(command);
  if (unset) {
    console.error(unset);
    return 1;
  }
  const config = loadConfig();
  const ledger = new Ledger(values.db ?? join(DESK_ROOT, "data", "desk.db"));
  // The recipe files, plus the league's variants and its promote, demote and retire calls.
  const recipes = leagueRecipes(loadRecipes(), ledger);
  let claimed: Trigger | null = null;
  try {
    if (SLOTTED.has(command)) {
      // Which trigger started this run and how late; a slot that already ran, or a scan that started
      // too late to be useful, does nothing (flow/trigger.ts).
      let trigger: Trigger;
      try {
        trigger = readTrigger(process.env, new Date());
      } catch (error) {
        throw new ConfigError((error as Error).message);
      }
      console.log(triggerLine(trigger));
      const ran = claimSlot(ledger, command, trigger);
      if (ran) {
        console.log(ran);
        return 0;
      }
      claimed = trigger;
      const late = lateRefusal(command, trigger);
      if (late) {
        await refuseLate(ledger, config, command, trigger, late);
        return 0;
      }
    }
    switch (command) {
      case "scan":
        await scan(ledger, config, recipes);
        await chief(ledger, config, recipes);
        return 0;
      case "crypto":
        await crypto(ledger, config, recipes);
        await chief(ledger, config, recipes);
        return 0;
      case "futures":
        await futures(ledger, config, recipes);
        await chief(ledger, config, recipes);
        return 0;
      case "intraday":
        await intraday(ledger, config, recipes);
        await chief(ledger, config, recipes);
        return 0;
      case "review":
        await runReview(ledger, config, recipes);
        await chief(ledger, config, recipes);
        return 0;
      case "journal":
        journal(ledger, config, Number(values.days ?? 10));
        return 0;
      case "tickets":
        listTickets(ledger, config, await spyBars(config));
        return 0;
      case "status":
        status(ledger, config, await spyBars(config));
        await chief(ledger, config, recipes, false);
        return 0;
      case "team":
        team(ledger, config);
        return 0;
      case "answers":
        answers(ledger, Number(values.days ?? 10));
        return 0;
      case "recipes":
        listRecipes(ledger, recipes);
        return 0;
      case "backtest": {
        const chosen = values.recipe
          ? recipes.filter((r) => r.name === values.recipe)
          : recipes.filter((r) => r.status !== "retired");
        if (chosen.length === 0) throw new ConfigError(`no recipe named "${values.recipe}"`);
        const years = Number(values.years ?? 3);
        if (!(years > 0)) throw new ConfigError("--years must be a positive number");
        const today = new Date().toISOString().slice(0, 10);
        await backtest({
          recipes: chosen,
          config,
          provider: tauric,
          ledger,
          symbols: values.symbols
            ? values.symbols.split(",").map((s) => s.trim().toUpperCase())
            : config.watchlist,
          from: values.from ?? shiftDays(today, -Math.round(years * 365.25)),
          to: values.to,
          tradesCsv: values.trades,
        });
        return 0;
      }
      case "league":
        await league(ledger, config, loadRecipes());
        return 0;
      case "scoreboard": {
        if (!scoreboardOn(config)) {
          console.log(
            'The scoreboard is off: set "scoreboard": { "enabled": true, "shadow": true } in desk.json.',
          );
          return 0;
        }
        console.log(
          scoreboardBlock(ledger, config, recipes, new Date().toISOString().slice(0, 10)).join("\n"),
        );
        return 0;
      }
      case "dial-test": {
        const years = Number(values.years ?? 3);
        if (!(years > 0)) throw new ConfigError("--years must be a positive number");
        const today = new Date().toISOString().slice(0, 10);
        await dialTest(
          tauric,
          recipes.filter((r) => r.status !== "retired"),
          config,
          config.watchlist,
          values.from ?? shiftDays(today, -Math.round(years * 365.25)),
          values.to,
        );
        return 0;
      }
      case "lab":
        await lab(ledger, config, values.force ?? false);
        return 0;
      case "replay":
        return replayIdea(ledger, positionals[1]);
      case "scout":
        await runScout(ledger);
        return 0;
      case "weekly": {
        const ai = aiDesk(ledger, config);
        const changes = await league(ledger, config, loadRecipes());
        const leads = await runScout(ledger);
        await weeklyNotes(ledger, config, leagueRecipes(loadRecipes(), ledger), ai, changes, leads);
        return 0;
      }
      case "walkforward": {
        const chosen = values.recipe
          ? recipes.filter((r) => r.name === values.recipe)
          : recipes.filter((r) => r.status !== "retired");
        if (chosen.length === 0) throw new ConfigError(`no recipe named "${values.recipe}"`);
        const whole = (v: string | undefined, d: number, what: string) => {
          const n = Number(v ?? d);
          if (!(Number.isInteger(n) && n > 0))
            throw new ConfigError(`--${what} must be a whole number above 0`);
          return n;
        };
        const years = Number(values.years ?? 3);
        if (!(years > 0)) throw new ConfigError("--years must be a positive number");
        const today = new Date().toISOString().slice(0, 10);
        await walkForwardReport({
          recipes: chosen,
          config,
          provider: tauric,
          ledger,
          symbols: values.symbols
            ? values.symbols.split(",").map((s) => s.trim().toUpperCase())
            : config.watchlist,
          from: values.from ?? shiftDays(today, -Math.round(years * 365.25)),
          to: values.to ?? today,
          trainMonths: whole(values.train, 12, "train"),
          testMonths: whole(values.test, 3, "test"),
          minTrades: 20,
          runs: whole(values.runs, 200, "runs"),
        });
        return 0;
      }
      case "dashboard": {
        const dir = values.out ?? join(DESK_ROOT, "data", "site");
        let spy: Bar[] | null = null;
        try {
          spy = await data().provider.dailyBars("SPY");
        } catch (error) {
          console.error(`  No SPY prices (${(error as Error).message}); the page shows the desk alone.`);
        }
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, "index.html"), buildDashboard(ledger, config, spy));
        writeFileSync(join(dir, "lessons.html"), lessonsHtml(loadLessons(), learningLog(ledger)));
        writeFileSync(
          join(dir, "league.html"),
          leagueHtml({
            table: lastLeagueTable(ledger),
            changes: leagueChanges(ledger),
            scout: lastScout(ledger),
            changelog: loadChangelog(),
            lab: lastLab(ledger),
            council: councilBoard(ledger, config, spy),
            councilChanges: loadCouncil(ledger)?.changes ?? [],
            yardsticks: benchmarks(ledger),
          }),
        );
        const health = chiefHealth({
          ledger,
          config,
          recipes,
          tickets: ledger.tickets(),
          spy,
          ai: aiDesk(ledger, config),
        });
        // Paper results only, for other apps to read. Your own fills are never in it.
        writeFileSync(
          join(dir, "desk.json"),
          `${JSON.stringify(
            {
              ...deskFeed(ledger.tickets(), config, spy),
              health,
            },
            null,
            2,
          )}\n`,
        );
        // The phone app: the same public data, shaped for five small screens.
        const swingIds = swingAlerted(ledger);
        const swingSet = new Set(swingIds);
        const shown = new Set(
          ledger
            .proposals()
            .filter((p) => p.status === "alerted" || swingSet.has(p.id))
            .slice(-30)
            .map((p) => p.symbol),
        );
        const ideaBars = new Map<string, Bar[]>();
        for (const symbol of shown) {
          try {
            ideaBars.set(symbol, await data().provider.dailyBars(symbol));
          } catch {
            // No chart for this one; the card still shows its levels.
          }
        }
        const mood =
          config.regime && spy
            ? regimeOn(config.regime.symbol, spy, config.regime.days, spy.at(-1)?.date ?? "")
            : null;
        writeAppSite(
          dir,
          appFeed({
            ideas: ledger.proposals(),
            graded: ledger.graded(),
            tickets: ledger.tickets(),
            config,
            spy,
            ivan: ledger.verdictsBy("ivan"),
            market: mood ? regimeLine(mood) : null,
            bars: ideaBars,
            journal: (() => {
              const w = currentWeights(ledger);
              return journalFeed(ledger, w.weights, w.fittedOn);
            })(),
            health,
            topPicks: topPicks(ledger),
            moods: (() => {
              const m = moodReport(ledger, recipes);
              const today = moodToday(ledger);
              return {
                today: today ? moodWords(today.label) : null,
                // The best-and-worst lines only: the heading and today's line are shown by the app itself.
                lines: moodReportLines(m)
                  .filter((l) => l.startsWith("- ") && !l.startsWith("- Today"))
                  .map((l) => l.slice(2)),
              };
            })(),
            scoreboard: scoreboardFeed(ledger, config),
            swingIds,
            monthCard: (() => {
              try {
                return JSON.parse(ledger.getState("monthcard:last") ?? "null") as MonthCard | null;
              } catch {
                return null;
              }
            })(),
            quant: (() => {
              try {
                return JSON.parse(ledger.getState(QUANT_SUMMARY_KEY) ?? "null") as QuantSummary | null;
              } catch {
                return null;
              }
            })(),
          }),
        );
        console.log(`Dashboard written to ${join(dir, "index.html")}, phone app to ${join(dir, "app")}`);
        return 0;
      }
      case "telegram":
        return await telegram(positionals[1], ledger, config);
      case "kill":
        killSwitchOn(ledger, process.env.GITHUB_ACTIONS ? "menu" : "cli");
        console.log('Kill switch on: no alerts until you run "resume".');
        console.log("IBKR orders: send /stop to the bridge bot.");
        return 0;
      case "resume":
        // Taps first: a Kill tapped just before must be logged now, or the next run would read it and
        // turn the switch back on. If the taps can't be read, nothing is resumed.
        await logTaps(buttonDesk(ledger));
        if (tapsUnread) {
          console.error("Not resumed: your taps could not be read, and a Kill may be waiting. Try again.");
          return 1;
        }
        // The kill switch only; the drawdown halt needs --halt, by hand after a review (flow/state.ts).
        console.log(
          resumeDesk(ledger, process.env.GITHUB_ACTIONS ? "menu" : "cli", values.halt ?? false, config),
        );
        return 0;
      default:
        throw new ConfigError(`unknown command "${command}"\n\n${USAGE}`);
    }
  } catch (error) {
    if (claimed) releaseSlot(ledger, command, claimed);
    throw error;
  } finally {
    ledger.close();
  }
}

async function scan(ledger: Ledger, config: DeskConfig, recipes: Recipe[]): Promise<void> {
  const desk = buttonDesk(ledger);
  // Taps made while "telegram listen" wasn't running, a kill switch above all, count before the scan.
  await logTaps(desk);
  await stockChecks(ledger, config, desk);
  const wide = await widen(ledger, config);
  console.log(
    `Scanning ${wide.watchlist.length} symbols with ${recipes.filter((r) => r.status !== "retired").length} recipes...`,
  );
  const moonshot = await moonshotList(ledger, config);
  const ai = aiDesk(ledger, config);
  const result = await morningScan({
    ledger,
    config: wide,
    recipes,
    provider: data().provider,
    alertsDir: join(DESK_ROOT, "data", "alerts"),
    ai: { apiKey: process.env.ANTHROPIC_API_KEY || undefined, budget: ai.budget("ivan") },
    adapter: paperAdapter(config, ledger),
    ...(moonshot ? { moonshot } : {}),
  });
  printGraded(
    result.review.graded.map((g) => ({
      symbol: g.proposal.symbol,
      side: g.proposal.side,
      status: g.proposal.status,
      o: g.worst,
    })),
  );
  printSettled(result.execution);
  if (result.review.halted)
    console.log(
      `\nHALTED: the paper account fell ${config.risk.drawdownHaltPct}% from its high. Run "resume --halt" on the desk after a review.`,
    );
  for (const e of result.dataErrors) console.error(`  data: ${e}`);
  if (result.closed) {
    console.log(`\nMarket closed today (${result.closed}): graded what finished, no new alerts.`);
    return;
  }
  if (!result.session) {
    // A trading day with no prices is a broken data source, not a quiet day: fail so the health ping says so.
    console.log("\nNo market data, so no scan.");
    noteDataOutage(ledger, "morning scan", result.dataErrors);
    process.exitCode = 1;
    return;
  }
  noteDataOutage(ledger, "morning scan", null);
  if (result.tooLate) {
    console.log(`\nToo late to plan today: ${result.tooLate}. Graded what finished, no new ideas.`);
    return;
  }
  console.log(`\nSession after ${dayLabel(result.session)}:`);
  if (result.mood) console.log(moodLine(result.mood));
  for (const h of result.heldBack ?? [])
    console.log(`MOOD GATE: ${h.proposal.symbol} ${h.proposal.side} ${h.reason}.`);
  if (config.caseAgainst && !process.env.ANTHROPIC_API_KEY)
    console.log("Ivan (case against) is off: set ANTHROPIC_API_KEY to turn him on.");
  if (result.watchOnly)
    console.log(`WATCH-ONLY: ${result.watchOnly}. Ideas are logged and graded, but none is sent.`);
  for (const alert of result.alerts) console.log(`\n${alert.text}`);
  if (result.alerts.length === 0 && !result.watchOnly) console.log("No alerts this morning.");
  if (result.vetoed.length) {
    console.log("\nTurned down by the Risk Desk or the market-mood check:");
    for (const v of result.vetoed) {
      console.log(`  ${v.proposal.symbol} ${v.proposal.side}: ${v.reasons.join("; ")}`);
      for (const f of v.flips ?? []) console.log(`    would flip it: ${f}`);
    }
  }
  if (result.quant) console.log(`\nQuinn: ${result.quant.note}.`);
  const notes = [
    result.moonshotIdeas ? `${result.moonshotIdeas} moonshot setups found` : "",
    result.shadow ? `${result.shadow} challenger ideas logged in shadow` : "",
    result.repeats ? `${result.repeats} ideas already logged by an earlier scan` : "",
    result.clones ? `${result.clones} left out as copies of a stronger idea (funds moving as one)` : "",
  ].filter(Boolean);
  if (notes.length) console.log(`\n${notes.join("; ")}.`);
  const reviewLines = result.selfReview.map(selfReviewLine);
  for (const line of reviewLines) console.log(line);
  if (reviewLines.length && desk)
    await phone.send("self-review", () => desk.bot.send(desk.chatId, reviewLines.join("\n")));
  if (result.alertFile) console.log(`Alerts saved to ${result.alertFile}`);
  await deliver(desk, ledger, config, result.alerts, ai);
}

/**
 * Sends a run's alerts, or holds them for the morning list: before its time nothing goes to the phone;
 * the first run after it sends the list, the held alerts and its own; later runs send alerts as they come.
 */
async function deliver(
  desk: ButtonDesk | null,
  ledger: Ledger,
  config: DeskConfig,
  fresh: readonly Alert[],
  ai: AiDesk | null = null,
  now: Date = new Date(),
): Promise<void> {
  if (tapsUnread) {
    console.log(
      "Nothing sent to the phone: your taps could not be read. Today's alerts wait for the next run.",
    );
    return;
  }
  const plan = morningDelivery(ledger, config, fresh, now);
  if (plan.stopped) {
    // The kill switch or the drawdown halt: nothing goes, and what was waiting never goes.
    takeQuietPings(ledger);
    console.log(
      `Nothing sent to the phone: ${plan.stopped}.${plan.suppressed ? ` ${plan.suppressed} waiting alert${plan.suppressed === 1 ? " was" : "s were"} dropped for good.` : ""}`,
    );
    return;
  }
  if (plan.stale)
    console.log(
      `Dropped ${plan.stale} held alert${plan.stale === 1 ? "" : "s"}: too late to enter today, so the prices were stale.`,
    );
  if (plan.hold) {
    if (fresh.length)
      console.log(
        `Holding ${fresh.length} alert${fresh.length === 1 ? "" : "s"} for the ${config.intraday?.digestAt} morning list.`,
      );
    return;
  }
  let alerts = plan.alerts;
  let topId: string | null = null;
  if (plan.header && plan.key) {
    if (!desk) {
      console.log("Phone alerts are off: set TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID in .env.");
      return;
    }
    // The top pick: the morning list's highest trade score, for a same-day hold. It leads the list,
    // and its alert goes out first with a gold badge. Logged so it keeps its own record.
    const today = newYorkNow(now).date;
    let top: { alertId: string; lines: string[] } | null = null;
    let sectors: SectorBoard | null = null;
    try {
      const spy = await data()
        .provider.dailyBars("SPY")
        .catch(() => null);
      // Not kept yet: the debate comes later, and the kept score must count its votes.
      const scoreOf = (p: ProposalRow) => previewPre(ledger, config, p, spy);
      const edges = await topPickEdges(ledger, alerts, spy, now).catch((error) => {
        console.error(`  top pick edges skipped (${(error as Error).message})`);
        return { byId: new Map<string, Edges>(), board: null };
      });
      sectors = edges.board;
      const pick = pickTop(
        alerts,
        (id) => ledger.proposal(id),
        scoreOf,
        (p) => edges.byId.get(p.id)?.boost ?? 0,
      );
      const p = pick ? ledger.proposal(pick.proposalId) : null;
      if (pick && p) {
        saveTopPick(ledger, today, p.id);
        topId = pick.id;
        alerts = [pick, ...alerts.filter((a) => a.id !== pick.id)];
        const outBy = `${clockLabel(outByFor(today, config.outBy, config.timezone))} ${config.timezoneLabel}`;
        const why = edges.byId.get(p.id)?.why ?? [];
        top = {
          alertId: pick.id,
          lines: [
            ...topPickLines(p, scoreOf(p), outBy, topRecord(ledger)),
            ...(why.length ? [`Edges: ${why.join(", ")}.`] : []),
          ],
        };
        console.log(`Top pick today: ${p.symbol}.`);
      }
    } catch (error) {
      // The list goes out without a top pick rather than not at all.
      console.error(`  morning list: no top pick (${(error as Error).message})`);
    }
    const header = digestText(ledger, config, alerts, now, top, plan.staleForList);
    const moves = quietPings(ledger);
    const econ = econDay(today, config);
    const note = econCoverageNote(today);
    if (note) console.log(note);
    let extra: string[] = [];
    try {
      extra = [
        ...(econ ? [econLine(econ)] : []),
        ...morningContextLines(await morningContext(ledger, config, alerts, now)),
        ...(sectors ? [sectorLine(sectors)] : []),
      ];
    } catch (error) {
      console.error(`  morning list: no market lines (${(error as Error).message})`);
    }
    if (moves.length) extra.push(`WATCH LIST (moved overnight): ${moves.join("; ")}.`);
    const lateNote = heldLateNote(ledger);
    if (lateNote) extra.push(lateNote);
    // Marked done only once it went. If it failed, its alerts wait too: the next run sends the list
    // and them together (unless their entry time has passed by then).
    const went = await sendMorningList(ledger, plan.key, now, () =>
      phone.must("morning list", () => desk.bot.send(desk.chatId, [header, ...extra].join("\n"))),
    );
    if (!went) {
      console.log(`The morning list did not go; its ${alerts.length} alerts wait for the next run.`);
      return;
    }
    console.log(`Sent the morning list (${alerts.length} ideas).`);
    if (moves.length) takeQuietPings(ledger);
    if (lateNote) holdLateNote(ledger, null);
  }
  await sendToPhone(desk, ledger, config, alerts, ai, topId);
}

/**
 * The market around the morning list's ideas, from data the desk already has: pre-market moves (Alpaca's
 * free data), the market mood, today's earnings on the watch list and the swing trades still open. Each
 * part that fails is left out; none holds the list back.
 */
async function morningContext(
  ledger: Ledger,
  config: DeskConfig,
  alerts: readonly Alert[],
  now: Date,
): Promise<MorningContext> {
  const today = newYorkNow(now).date;
  const ctx: MorningContext = {};
  const provider = data().provider;
  const prevClose = async (symbol: string) => {
    const bars = (await provider.dailyBars(symbol)).filter((b) => b.date < today);
    return { bars, close: bars.at(-1)?.close ?? 0 };
  };
  const index = ["SPY", "QQQ"];
  const watch = config.watchlist.filter((s) => !index.includes(s)).slice(0, 30);
  const keys = alpacaKeys();
  if (keys) {
    try {
      const pre = await alpacaPreMarket(keys, [...index, ...watch], today);
      const rows = async (symbols: string[]) => {
        const out: { symbol: string; prevClose: number; last: number }[] = [];
        for (const symbol of symbols) {
          const q = pre.get(symbol);
          if (!q) continue;
          try {
            out.push({ symbol, prevClose: (await prevClose(symbol)).close, last: q.last });
          } catch {
            // No prior close: leave the symbol out.
          }
        }
        return out;
      };
      ctx.market = await rows(index);
      ctx.movers = await rows(watch);
    } catch (error) {
      console.error(`  morning list: no pre-market moves (${(error as Error).message})`);
    }
  }
  if (config.regime) {
    try {
      const { bars } = await prevClose(config.regime.symbol);
      const last = bars.at(-1)?.date;
      if (last) ctx.regime = regimeOn(config.regime.symbol, bars, config.regime.days, last);
    } catch {
      // The mood line is left out.
    }
  }
  const names = new Set([
    ...config.watchlist,
    ...alerts.map((a) => ledger.proposal(a.proposalId)?.symbol ?? ""),
  ]);
  ctx.earnings = reportsOn(ledger, today, names, now);
  ctx.swings = swingsHeld(ledger, leagueRecipes(loadRecipes(), ledger), today).map((s) => ({
    symbol: s.proposal.symbol,
    side: s.proposal.side,
    lastSession: s.lastSession,
    dayLabel: dayLabel(s.lastSession),
  }));
  return ctx;
}

/** The alert as sent to the phone: the plain line and the app link first, then the full detail. */
function phoneText(ledger: Ledger, proposalId: string, detail: string): string {
  const proposal = ledger.proposal(proposalId);
  if (!proposal) return detail;
  const base = appUrl();
  return plainAlert(
    plainLine(proposal, score10(ledger, proposal)),
    base ? cardLink(base, proposalId) : null,
    detail,
  );
}

/** The alert text with the auto-take line added while auto-take is on. */
function withTakeLine(config: DeskConfig, text: string): string {
  return autoTakeOn(config) ? `${text}\n${AUTO_TAKE_LINE}` : text;
}

/** The dressed-up caption with the auto-take line added while auto-take is on. */
function fancyTake(config: DeskConfig, fancy: Fancy): Fancy {
  return autoTakeOn(config) ? { ...fancy, html: `${fancy.html}\n<i>${html(AUTO_TAKE_LINE)}</i>` } : fancy;
}

/**
 * An idea's 0-10 trade score: the one kept when it was alerted, else (an older idea) where its setup
 * strength ranks among every idea logged.
 */
function score10(ledger: Ledger, p: Pick<Proposal, "id" | "score">): number {
  return (
    ledger.scoreOf(p.id)?.pre ??
    scoreRank(
      ledger.proposals().map((q) => q.score),
      p.score,
    )
  );
}

/** The chart card's content for a logged idea: levels, score meter and likely 5-day range. */
function cardInput(
  ledger: Ledger,
  config: DeskConfig,
  proposal: Proposal,
  bars: Bar[],
  test = false,
): CardInput {
  const upTo = bars.filter((b) => b.date <= proposal.basedOn);
  return alertCard(proposal, upTo, config, test, {
    score: test ? 7.5 : score10(ledger, proposal),
    range: likelyRange(upTo, 5),
  });
}

/** The dressed-up caption and app link for an idea's alert. */
function fancyOf(
  ledger: Ledger,
  input: CardInput,
  proposal: Proposal,
  hold?: string,
  warn?: string,
  ticket?: CardTicket,
): Fancy {
  const base = appUrl();
  return {
    html: alertCaption({
      p: proposal,
      score: input.score ?? 5,
      rough: proposal.id === "test" || scoreIsRough(ledger),
      top: input.topPick === true,
      range: input.range ?? null,
      hold: hold ?? input.hold,
      warn,
      ticket: input.topPick === true ? ticket : undefined,
    }),
    link: base && proposal.id !== "test" ? cardLink(base, proposal.id) : null,
  };
}

/** Sends alerts with their chart cards, or says why phone alerts are off. */
async function sendToPhone(
  desk: ButtonDesk | null,
  ledger: Ledger,
  config: DeskConfig,
  alerts: readonly Alert[],
  ai: AiDesk | null = null,
  topId: string | null = null,
): Promise<void> {
  if (alerts.length === 0) return;
  if (!desk) {
    console.log("Phone alerts are off: set TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID in .env.");
    return;
  }
  // Keep each idea's trade score first, so the text, card and caption all show the same number.
  const spy = await data()
    .provider.dailyBars("SPY")
    .catch(() => null);
  // After the debate, so the agreement check counts the votes, weighted by each seat's record.
  const debated = await withDebate(ledger, await withFilings(ledger, config, alerts), ai);
  for (const a of alerts) {
    const p = ledger.proposal(a.proposalId);
    if (p) preFor(ledger, config, p, spy);
  }
  const withNotes = debated.map((a) => ({
    ...a,
    text: withTakeLine(config, phoneText(ledger, a.proposalId, a.text)),
  }));
  // Your own logged fills, for the wash-sale warning on new buys. Private: Telegram only.
  const fillFacts = ledger
    .myFills()
    .filter(isRealFill)
    .flatMap((fill) => {
      const alert = ledger.alert(fill.alertId);
      const p = alert ? ledger.proposal(alert.proposalId) : null;
      return p ? [{ fill, symbol: p.symbol, side: p.side }] : [];
    });
  // One fetch of bars per symbol serves both the card and the caption.
  const bars = new Map<string, Promise<Bar[]>>();
  const inputFor = async (alert: Alert) => {
    const proposal = ledger.proposal(alert.proposalId);
    if (!proposal) throw new Error("idea not in the ledger");
    let b = bars.get(proposal.symbol);
    if (!b) {
      b = data().provider.dailyBars(proposal.symbol);
      bars.set(proposal.symbol, b);
    }
    const input = cardInput(ledger, config, proposal, await b);
    return { proposal, input: alert.id === topId ? { ...input, topPick: true } : input };
  };
  const { sent, errors } = await sendAlerts(
    desk,
    withNotes,
    async (alert) => cardPng((await inputFor(alert)).input),
    async (alert) => {
      const { proposal, input } = await inputFor(alert);
      const wash = proposal.side === "long" ? washSaleHit(proposal.symbol, fillFacts, new Date()) : null;
      // The card writes out the ticket itself (the one the paper engine grades and the bridge sends).
      const ticket =
        ledger.ticket(`ticket:${proposal.id}`)?.ticket ??
        (alert.shares > 0 ? buildTicket(proposal, alert.shares, config, alert.createdAt) : undefined);
      return fancyTake(
        config,
        fancyOf(ledger, input, proposal, undefined, wash ? washSaleLine(wash) : undefined, ticket),
      );
    },
  );
  for (const e of errors) console.error(`  telegram: ${e}`);
  console.log(`Sent ${sent} of ${alerts.length} alerts to Telegram.`);
  phone.note("alerts", sent, alerts.length - sent);
  // A run that didn't reach the phone must not look green: the health ping fails, and the next run
  // sends the missing alerts again (flow/digest.ts).
  if (sent < alerts.length) process.exitCode = 1;
}

/** Mo's short list for today, or undefined when moonshots are off. Either source may fail alone. */
async function moonshotList(
  ledger: Ledger,
  config: DeskConfig,
): Promise<{ recipe: Recipe; symbols: string[]; notes: [string, string][] } | undefined> {
  if (!config.moonshot) return undefined;
  const list = await scoutMoonshots(config.moonshot, {
    today: new Date().toISOString().slice(0, 10),
    exclude: new Set(config.watchlist),
    ledger,
  });
  for (const e of list.errors) console.error(`  moonshots: ${e}`);
  console.log(
    `Mo (moonshots): ${list.candidates.length} names on the list${list.shortDate ? `, short interest as of ${list.shortDate}` : ""}.`,
  );
  return {
    recipe: moonshotRecipe(config.moonshot),
    symbols: list.candidates.map((c) => c.symbol),
    notes: list.candidates.map((c) => [c.symbol, c.reasons.join(", ")]),
  };
}

/** The scan during the session: today's prices so far, new ideas only. Taps are logged first. */
/** Exit cues for the ideas you marked as taken (flow/exitCues.ts), in market hours. Never fails the run. */
async function runExitCues(
  ledger: Ledger,
  config: DeskConfig,
  recipes: Recipe[],
  desk: ButtonDesk | null,
  keys: AlpacaKeys,
  now = new Date(),
): Promise<void> {
  if (!desk) return;
  const ny = newYorkNow(now);
  if (ny.minutes < 9 * 60 + 30 || ny.minutes >= 16 * 60) return;
  try {
    const holdOf = holdsOf(recipes);
    const open = new Set(ledger.ungraded().map((p) => p.id));
    const since = new Date(now.getTime() - 10 * 86_400_000).toISOString();
    const outByToday = zonedInstant(
      ny.date,
      outByFor(ny.date, config.outBy, config.timezone),
      config.timezone,
    );
    const taken: Taken[] = [];
    for (const alert of ledger.alertsSince(since)) {
      if (!open.has(alert.proposalId) || !takenOnPaper(ledger, alert.id, config)) continue;
      const p = ledger.proposal(alert.proposalId);
      if (!p) continue;
      const dayTrade = spottedIntraday(p.id) || holdOf(p.recipeId) === 1;
      // The session it trades in, not the day it was sent: a plan sent the evening before counts too.
      taken.push({ alert, p, dayTrade, outBy: dayTrade && tradesOn(p, ny.date) ? outByToday : null });
    }
    if (taken.length === 0) return;
    const quotes = await alpacaSnapshots(keys, [...new Set(taken.map((t) => t.p.symbol))]);
    const prices = new Map([...quotes].map(([symbol, q]) => [symbol, q.last]));
    const n = await sendCues(ledger, taken, prices, (text) =>
      phone.must("exit cue", () => desk.bot.send(desk.chatId, text, { html: true })),
    );
    if (n) console.log(`Exit cues: ${n} sent.`);
  } catch (error) {
    console.error(`  exit cues skipped (${(error as Error).message})`);
  }
}

/** The opening check on the top pick, once a day just before the open. Never fails the run. */
async function runOpeningCheck(ledger: Ledger, desk: ButtonDesk | null, keys: AlpacaKeys): Promise<void> {
  if (tapsUnread) return;
  // It says where to buy: not while the kill switch or the drawdown halt is on.
  if (!desk || phoneStop(ledger)) return;
  try {
    const done = await openingCheck(ledger, {
      preMarket: (symbols, date) => alpacaPreMarket(keys, symbols, date),
      dailyBars: (symbol) => data().provider.dailyBars(symbol),
      send: (text) => phone.must("opening check", () => desk.bot.send(desk.chatId, text, { html: true })),
    });
    if (done) console.log(`Top pick ${done}.`);
  } catch (error) {
    console.error(`  opening check skipped (${(error as Error).message})`);
  }
}

async function intraday(ledger: Ledger, config: DeskConfig, recipes: Recipe[]): Promise<void> {
  const desk = buttonDesk(ledger);
  await logTaps(desk);
  await stockChecks(ledger, config, desk);
  const keys = alpacaKeys();
  if (!keys) {
    console.log(
      "Intraday scan skipped: it needs ALPACA_API_KEY_ID and ALPACA_API_SECRET_KEY for live prices.",
    );
    return;
  }
  await runOpeningCheck(ledger, desk, keys);
  await runExitCues(ledger, config, recipes, desk, keys);
  const moonList = lastMoonshots(ledger);
  const wide = await widen(ledger, config);
  const ai = aiDesk(ledger, config);
  const result = await intradayScan({
    ledger,
    config: wide,
    recipes,
    provider: data().provider,
    live: (symbols, phase) =>
      phase === "pre-market"
        ? alpacaPreMarket(keys, symbols, newYorkNow().date)
        : alpacaSnapshots(keys, symbols),
    ai: { apiKey: process.env.ANTHROPIC_API_KEY || undefined, budget: ai.budget("ivan") },
    adapter: paperAdapter(config, ledger),
    minutes: alpacaMinutes(keys),
    ...(config.moonshot && moonList
      ? {
          moonshot: {
            recipe: moonshotRecipe(config.moonshot),
            symbols: moonList.candidates.map((c) => c.symbol),
          },
        }
      : {}),
  });
  for (const e of result.dataErrors) console.error(`  data: ${e}`);
  if (result.outage) {
    // A trading day with no prices is a broken data source, not a quiet scan: the run ends red.
    noteDataOutage(ledger, "intraday scan", [...result.dataErrors, `all: ${result.skipped}`]);
    process.exitCode = 1;
  } else if (!result.skipped) noteDataOutage(ledger, "intraday scan", null);
  if (result.skipped) {
    console.log(`Intraday scan skipped: ${result.skipped}.`);
    ledger.finishRun(ledger.startRun("intraday"), `nothing scanned: ${result.skipped}`);
    // Still the first run after the morning list's time, maybe: send what was held.
    await deliver(desk, ledger, config, [], ai);
    return;
  }
  if (result.watchOnly) console.log(`WATCH-ONLY: ${result.watchOnly}. Ideas are logged, none is sent.`);
  for (const alert of result.alerts) console.log(`\n${alert.text}`);
  for (const v of result.vetoed) {
    console.log(`  turned down: ${v.proposal.symbol} ${v.proposal.side}: ${v.reasons.join("; ")}`);
    for (const f of v.flips ?? []) console.log(`    would flip it: ${f}`);
  }
  console.log(
    `Intraday: ${result.ideas} setups on today's prices, ${result.repeats} already logged${result.clones ? `, ${result.clones} left out as copies` : ""}, ${result.alerts.length} new alerts${result.shadow ? `, ${result.shadow} from benched champions logged in shadow` : ""}.`,
  );
  await deliver(desk, ledger, config, result.alerts, ai);
}

/** One league round on the last three years of the watch list, with its changes sent to your phone. */
async function league(ledger: Ledger, config: DeskConfig, base: Recipe[]): Promise<LeagueChange[]> {
  const today = new Date().toISOString().slice(0, 10);
  const from = shiftDays(today, -Math.round(3 * 365.25));
  const active = leagueRecipes(base, ledger).filter((r) => r.status !== "retired");
  console.log(
    `League: ${active.length} recipes on ${config.watchlist.length} symbols, ${from} to ${today}...`,
  );
  const { series, regimeBars } = await loadSeries(tauric, config.watchlist, active, config, from, today);
  if (series.size === 0) {
    console.log("No market data, so no league run.");
    return [];
  }
  const desk = buttonDesk(ledger);
  const weekly = new Outbox();
  // The Doctor: each benched champion's recent trades replayed as they were and one change at a time.
  for (const recipe of active.filter((r) => r.status === "champion" && isBenched(ledger, r.id))) {
    const traded = doctorSymbols(ledger, recipe.id);
    if (!traded.length) continue;
    const own = await loadSeries(tauric, traded, [recipe], config, shiftDays(today, -180), today);
    if (!own.series.size) continue;
    const d = diagnose({ recipe, ledger, series: own.series, regimeBars: own.regimeBars, config });
    if (!d) continue;
    saveDiagnosis(ledger, d);
    console.log(`Doctor: ${d.summary}.`);
    weekly.add(`DOCTOR: ${d.summary}.`);
    logLearning(ledger, [
      {
        on: today,
        kind: "doctor",
        subject: d.name,
        text: `${d.summary.startsWith(`${d.name}: `) ? d.summary.slice(d.name.length + 2) : d.summary}.`,
      },
    ]);
  }
  // The trade autopsy: how much of each recipe's best price its exits kept.
  for (const a of autopsy(ledger.graded())) {
    const name = active.find((r) => r.id === a.recipeId)?.name;
    if (!name) continue;
    console.log(`Autopsy: ${autopsyLine(a, name)}.`);
  }
  // The School: the Doctor's best change for each benched champion, bred as a challenger to prove itself.
  const courses: Course[] = Object.values(diagnoses(ledger)).flatMap((d) =>
    d.best && active.some((r) => r.id === d.recipeId && isBenched(ledger, r.id))
      ? [{ parentId: d.recipeId, genes: d.best.genes, change: d.best.change, diagnosedTo: d.to }]
      : [],
  );
  // The full money gate (trades, average R, its floor, costs doubled, drawdown, SPY), saved per bucket.
  const gate = saveGateVerdicts(ledger, config, await spyBars(config));
  // SPY reaching back far enough for a full mood on every day of the window (risk/mood.ts), so the
  // back-fill and the mood gate read the same moods the live scans do.
  let spyMoods: Bar[] | null = null;
  if (config.regime)
    try {
      spyMoods = completedBars(
        await tauric.dailyBars(config.regime.symbol, moodHistoryStart(from, config.regime.days), today),
      );
    } catch (error) {
      if (!(error instanceof DataError)) throw error;
      spyMoods = regimeBars;
    }
  // Moods for ideas that have none yet, from those SPY bars (each read only up to its own day).
  if (config.regime && spyMoods) {
    const filled = backfillMoods(ledger, spyMoods, config.regime.days, config.regime.symbol);
    if (filled.tagged + filled.unknown)
      console.log(
        `Moods: ${filled.tagged} ideas tagged, ${filled.unknown} left unknown (no bars for their day).`,
      );
  }
  const {
    table: board,
    changes,
    upgrades,
    gate: gateBook,
  } = runLeague({
    base,
    ledger,
    series,
    regimeBars,
    moodBars: spyMoods,
    config,
    from,
    to: today,
    courses,
    gatePassed: gate.core.passed,
  });
  table(
    ["Recipe", "Status", "Side", "Hold-out R", "Trades", "MC median", "MC positive", "Forward R", "Graded"],
    board.rows.map((x) => [
      x.name,
      x.status,
      x.side,
      fmtR(x.holdout.avgR),
      String(x.holdout.trades),
      fmtR(x.mc.medianAvgR),
      x.mc.positiveShare === null ? "-" : `${Math.round(x.mc.positiveShare * 100)}%`,
      fmtR(x.forward.avgR),
      String(x.forward.graded),
    ]),
  );
  const lines = changes.map(leagueLine);
  console.log(lines.length ? lines.join("\n") : "No changes this round.");
  logLearning(
    ledger,
    changes.map((c) => ({
      on: c.at.slice(0, 10),
      kind: "league" as const,
      subject: c.name,
      text: `${c.action}: ${c.reason}`,
    })),
  );
  weekly.add(lines.join("\n"));
  // Weekly review, monthly upgrades: the same-days comparisons, the mood gate, the mood report and the
  // scorecards, every week; the changes they lead to wait for their monthly date (flow/cadence.ts).
  const current = leagueRecipes(base, ledger);
  const gateLines = updateGate(ledger, gateBook, today, new Map(current.map((r) => [r.id, r.name])));
  if (!gateOn(config))
    gateLines.push('MOOD GATE: switched off in desk.json ("moodGate"), so nothing is held back.');
  const moods = moodReportLines(moodReport(ledger, current));
  const cards = [...scorecardLines(ledger, current, today), `- ${adoptWeightsIfDue(ledger, today)}`];
  // The scoreboard, in shadow: it ranks and records, and a failure here never reaches the rest of the report.
  const boardLines = scoreboardBlock(ledger, config, current, today);
  const upkeep = [
    upgrades.join("\n"),
    gateLines.join("\n"),
    moods.join("\n"),
    cards.join("\n"),
    boardLines.join("\n"),
  ].filter(Boolean);
  console.log(`\n${upkeep.join("\n\n")}`);
  for (const part of upkeep) weekly.add(part);
  const holds = [
    holdBoardText(holdBoard(leagueRecipes(base, ledger), ledger.graded())),
    swingRecordText(swingRecord(leagueRecipes(base, ledger), ledger.graded(), swingAlerted(ledger))),
  ].join("\n\n");
  console.log(`\n${holds}`);
  weekly.add(holds);
  // The council's weekly check: the kill rule and losers swapped for the next survivor.
  const councilChanges = councilWeekly(ledger);
  const seats = councilChanges.map((c) => `COUNCIL: ${c.name} ${c.action}: ${c.reason}.`);
  logLearning(
    ledger,
    councilChanges.map((c) => ({
      on: c.at.slice(0, 10),
      kind: "council" as const,
      subject: c.name,
      text: `${c.action}: ${c.reason}`,
    })),
  );
  const council = [...seats, councilBoardText(councilBoard(ledger, config, await spyBars(config)))].join(
    "\n",
  );
  console.log(`\n${council}`);
  if (loadCouncil(ledger)) weekly.add(council);
  // The DESK VOTES board: how each AI specialist's votes did, the deputy and the vote weights.
  const votes = deskVotesText(voteRecord(ledger));
  if (votes) weekly.add(votes);
  // Yardsticks: each graded alert beside a random same-sector stock, SPY and a plain trend rule.
  const yard = await yardsticks(ledger, config);
  console.log(`\n${yard}`);
  weekly.add(yard);
  // Quinn, the quant desk: the top of its own weekly report (desk/quant writes it each Saturday).
  const quant = quantWeekly(config);
  if (quant) {
    console.log(`\n${quant}`);
    weekly.add(quant);
  }
  // The research's filters tested on the desk's own new graded ideas, in shadow (lab/experiments.ts).
  const forward = await forwardRound({
    ledger,
    spy: await spyBars(config),
    bars: (symbol) => data().provider.dailyBars(symbol, shiftDays(today, -500), today),
    today,
  });
  console.log(`\n${forward.join("\n")}`);
  weekly.add(forward.join("\n"));
  // Two QQQ rules followed on paper, reporting only (lab/qqqTrackers.ts).
  const minuteKeys = alpacaKeys();
  const minuteSource = minuteKeys ? alpacaMinutes(minuteKeys, patient()) : null;
  const trackers = await trackerRound({
    ledger,
    daily: (symbol, start) => data().provider.dailyBars(symbol, start),
    minutes: minuteSource ? (symbol, date) => minuteSource.minuteBars(symbol, date) : null,
    today,
  });
  console.log(`\n${trackers.join("\n")}`);
  weekly.add(trackers.join("\n"));
  // What the desk learned this week, in plain words, ahead of the long report (report/learningLog.ts).
  const learned = learnedBlock(ledger, current, today);
  console.log(`\n${learned}`);
  if (desk) await phone.send("what the desk learned", () => desk.bot.send(desk.chatId, learned));
  if (desk)
    await phone.send("weekly league report", () =>
      weekly.flush("WEEKLY LEAGUE REPORT", (t) => desk.bot.send(desk.chatId, t)),
    );
  return changes;
}

/** The weekly WHAT THE DESK LEARNED message: the last seven days of the learning log and what it waits on. */
function learnedBlock(ledger: Ledger, recipes: readonly Recipe[], today: string): string {
  const waiting = waitingLines({
    recipes: recipes.filter((r) => r.status !== "retired"),
    graded: ledger.graded(),
    isBenched: (id) => isBenched(ledger, id),
    probation: probations(ledger),
    milestones: {
      reviewWindow: REVIEW_WINDOW,
      reviewDays: REVIEW_DAYS,
      killR: KILL_DRAWDOWN_R,
      forwardMin: LEAGUE.forwardMin,
      probationIdeas: PROBATION.ideas,
    },
  });
  return learnedLines(learningLog(ledger), today, waiting).join("\n");
}

/**
 * The scoreboard's weekly block (lab/scoreboardRound.ts), or no lines when it is switched off. Shadow only:
 * it saves its own table and state and changes nothing else. An error becomes a line saying so.
 */
function scoreboardBlock(
  ledger: Ledger,
  config: DeskConfig,
  recipes: readonly Recipe[],
  today: string,
): string[] {
  const { summary, error } = safeScoreboard({ ledger, recipes, config, today });
  if (error !== null) return scoreboardFailedLines(error);
  return summary ? scoreboardLines(summary) : [];
}

/** Most SEC sector lookups one weekly run makes; the rest are filled on later runs. */
const SECTOR_LOOKUPS = 200;

async function yardsticks(ledger: Ledger, config: DeskConfig): Promise<string> {
  const get = secGetter();
  const universe = JSON.parse(ledger.getState("universe:last") ?? "[]") as string[];
  let lookups = 0;
  let owed = false; // a sector this run couldn't read: budget spent or the SEC failed
  const sector = async (symbol: string): Promise<string | null> => {
    const saved = savedSector(ledger, symbol);
    if (saved !== null || !get) return saved;
    if (lookups >= SECTOR_LOOKUPS) {
      owed = true;
      return null;
    }
    lookups++;
    try {
      return await sectorOf(symbol, { ledger, get });
    } catch {
      owed = true;
      return null;
    }
  };
  const cache = new Map<string, Bar[] | null>();
  const barsFor = async (symbol: string): Promise<Bar[] | null> => {
    if (!cache.has(symbol)) {
      try {
        cache.set(symbol, await data().provider.dailyBars(symbol));
      } catch (error) {
        if (!(error instanceof DataError)) throw error;
        cache.set(symbol, null);
      }
    }
    return cache.get(symbol) ?? null;
  };
  // The draw must come from a complete sector list, or it isn't random: while lookups are still owed,
  // the idea's SPY and trend parts are saved and its peer is drawn on a later run.
  const pool = async (symbol: string): Promise<string[] | null> => {
    // Owed is per idea: one SEC error must not leave every later idea without a peer this run.
    owed = false;
    const own = await sector(symbol);
    if (own === null) return owed ? null : [];
    if (!own) return [];
    const out: string[] = [];
    for (const s of universe) if (s !== symbol && (await sector(s)) === own) out.push(s);
    return owed ? null : out;
  };
  const made = await benchmarkGraded({ ledger, spy: await spyBars(config), barsFor, pool });
  const note = get
    ? ""
    : "\n(No SEC_CONTACT_EMAIL, so no same-sector comparison; SPY and the trend rule still run.)";
  console.log(`Yardsticks: ${made.length} new alerts benchmarked.`);
  return `${benchText(benchmarks(ledger))}${note}`;
}

/**
 * The strategy lab: a full rebuild once a quarter (or now with --force). Plain code only: no AI.
 * Records every test in the trial ledger and seats the survivors on the council.
 */
async function lab(ledger: Ledger, config: DeskConfig, force: boolean): Promise<void> {
  const now = new Date();
  const day = now.getUTCDay();
  const hour = now.getUTCHours();
  if (day >= 1 && day <= 5 && hour >= 11 && hour < 22) {
    console.log(
      "The lab takes up to two hours and would hold up the market-hours scans, so it doesn't run on weekdays between 11:00 and 22:00 UTC. Run it in the evening or at the weekend.",
    );
    return;
  }
  if (!force && !labDue(ledger)) {
    const last = lastLab(ledger);
    console.log(
      `The lab ran on ${last?.at.slice(0, 10)}; the next full retest is due ${LAB.retestDays} days after that. Use --force to run it now.`,
    );
    return;
  }
  const source = data();
  const groups = await labGroups({
    provider: source.provider,
    batch: source.batch,
    ledger,
    config,
    log: console.log,
  });
  if (groups.length === 0) {
    console.log("No market data, so no lab run.");
    return;
  }
  const started = Date.now();
  // Your rules that passed their first test are retested with the library at each full retest.
  const report = runLab({
    groups,
    ledger,
    log: console.log,
    recipes: [...libraryRecipes(), ...passedRuleRecipes(ledger)],
  });
  saveLab(ledger, report);
  const seats = formCouncil(ledger, report);
  console.log(`Lab finished in ${Math.round((Date.now() - started) / 1000)} seconds.\n`);
  table(
    ["Rule", "Market", "Kind", "OOS trades", "Avg R", "Deflated Sharpe", "Haircut Sharpe", "SPY", "Verdict"],
    [...report.candidates]
      .sort((a, b) => (b.dsr ?? 0) - (a.dsr ?? 0))
      .slice(0, 40)
      .map((c) => [
        c.recipe.name,
        c.market,
        c.kind,
        String(c.oos.trades),
        fmtR(c.oos.avgR),
        c.dsr === null ? "-" : `${Math.round(c.dsr * 100)}%`,
        String(c.haircut ?? "-"),
        String(c.spySharpe ?? "-"),
        c.verdict === "survivor" ? "passed" : c.reason.slice(0, 60),
      ]),
  );
  const lines = [...labSummary(report), ...seats.map((c) => `COUNCIL: ${c.name} ${c.action}: ${c.reason}.`)];
  console.log(`\n${lines.join("\n")}`);
  for (const c of report.survivors) console.log(`  ${candidateLine(c)}`);
  const desk = buttonDesk(ledger);
  if (desk) await phone.send("lab summary", () => desk.bot.send(desk.chatId, lines.join("\n")));
  await gapGoTest(ledger, groups, desk);
}

/** The gap-and-go lab test (lab/gapGo.ts) on the lab's stock data. Lab only; never fails the run. */
async function gapGoTest(
  ledger: Ledger,
  groups: readonly LabGroup[],
  desk: ButtonDesk | null,
): Promise<void> {
  const keys = alpacaKeys();
  if (!keys) {
    console.log("Gap-and-go test skipped: it needs Alpaca keys for minute bars.");
    return;
  }
  try {
    const series = new Map<string, Bar[]>();
    for (const g of groups) if (g.market !== "crypto") for (const [s, b] of g.series) series.set(s, b);
    const from = shiftDays(newYorkNow().date, -730);
    const result = await runGapGo(series, from, (symbol, date) => alpacaDayMinutes(keys, symbol, date));
    ledger.setState("lab:gapgo", JSON.stringify(result));
    const text = gapGoText(result);
    console.log(`\n${text}`);
    if (desk) await phone.send("gap-and-go test", () => desk.bot.send(desk.chatId, text));
  } catch (error) {
    console.error(`  gap-and-go test: ${(error as Error).message}`);
  }
}

/**
 * Each top-pick candidate's edges (flow/edges.ts) and the sector board. Free lookups only; any that fail
 * are left out, so the pick falls back to the trade score alone.
 */
async function topPickEdges(
  ledger: Ledger,
  alerts: readonly Alert[],
  spy: readonly Bar[] | null,
  now: Date,
): Promise<{ byId: Map<string, Edges>; board: SectorBoard | null }> {
  const today = newYorkNow(now).date;
  const source = data();
  const etfBars = new Map<string, Bar[]>();
  for (const etf of SECTOR_ETFS) {
    const bars = await source.provider.dailyBars(etf).catch(() => null);
    if (bars) etfBars.set(etf, bars);
  }
  const board = sectorBoard(etfBars, spy);
  const keys = alpacaKeys();
  const alpacaGet = (url: string) =>
    keys
      ? dataFetch(url, { "APCA-API-KEY-ID": keys.keyId, "APCA-API-SECRET-KEY": keys.secret })
      : Promise.resolve(new Response(null, { status: 401 }));
  const byId = new Map<string, Edges>();
  for (const a of alerts) {
    if (!isEligible(a.proposalId)) continue;
    const p = ledger.proposal(a.proposalId);
    if (!p) continue;
    const bars = await source.provider.dailyBars(p.symbol).catch(() => null);
    const last = bars?.at(-1);
    const prior = bars ? bars.slice(-21, -1).map((b) => b.volume) : [];
    byId.set(
      p.id,
      edgesOf(
        {
          side: p.side,
          volume: last?.volume ?? null,
          avgVolume: prior.length === 20 ? prior.reduce((x, y) => x + y, 0) / 20 : null,
          overview: await overviewOf(
            ledger,
            p.symbol,
            today,
            process.env.ALPHAVANTAGE_API_KEY,
            budgeted(ledger, "overview", earningsFetch),
          ),
          freshNews: keys ? await freshNewsCount(p.symbol, now, alpacaGet) : 0,
        },
        board,
      ),
    );
  }
  return { byId, board };
}

/**
 * Your queued /rule texts: the rule writer reads each, the lab tests it, and the answer goes to your
 * phone. Runs from the nightly check, never in market hours (the lab's data load is heavy). At most two a
 * night; the rest wait.
 */
async function testRules(
  ledger: Ledger,
  config: DeskConfig,
  desk: ButtonDesk,
  now = new Date(),
): Promise<void> {
  const ai = aiDesk(ledger, config);
  const frozen = freezeStatus(config, ledger.recentRuns(5000))?.on === true;
  const swarmOn = ai.allowed("swarm") && !swarmRanToday(ledger, now) && !frozen;
  if (queuedRules(ledger).length === 0 && !swarmOn) return;
  const day = now.getUTCDay();
  const hour = now.getUTCHours();
  if (day >= 1 && day <= 5 && hour >= 11 && hour < 22) {
    console.log("Rule tests wait for the evening.");
    return;
  }
  let groups: Awaited<ReturnType<typeof labGroups>> | null = null;
  const loadGroups = async () => {
    if (!groups) {
      const source = data();
      groups = await labGroups({ provider: source.provider, batch: source.batch, ledger, config });
    }
    return groups;
  };
  for (let k = 0; k < 2; k++) {
    if (queuedRules(ledger).length > 0 && testsLeft(ledger, "you", now) === 0) {
      console.log("Rule tests: this month's allowance is used; your rules wait.");
      break;
    }
    const text = takeQueuedRule(ledger);
    if (!text) break;
    const written = await writeRule(text, {
      create: ai.caller("rules"),
      model: ai.settings.model,
      budget: ai.budget("rules"),
    });
    if (!written.draft) {
      await phone.send("rule test", () =>
        desk.bot.send(desk.chatId, `I couldn't test your rule "${text.slice(0, 120)}": ${written.problem}.`),
      );
      continue;
    }
    if ((await loadGroups()).length === 0) {
      queueRule(ledger, text);
      console.log("No market data for the rule test; it stays queued.");
      return;
    }
    const num = nextRuleNum(ledger);
    const recipe = customRecipe(written.draft, num);
    const result = testRule(recipe, await loadGroups(), ledger);
    noteTest(ledger, "you", now);
    saveRule(ledger, {
      num,
      text,
      draft: written.draft,
      recipeId: recipe.id,
      testedAt: now.toISOString(),
      verdict: result.passed ? "passed" : "failed",
      lines: result.lines,
    });
    const draft = written.draft;
    const settings = `${written.draft.side === "long" ? "Buy" : "Short"}, hold ${written.draft.holdDays} session${written.draft.holdDays === 1 ? "" : "s"}, stop ${written.draft.stopAtr} ATR, first target ${written.draft.target1R}R.`;
    await phone.send("rule test", () =>
      desk.bot.send(
        desk.chatId,
        [
          `Rule #${num}: ${draft.summary}`,
          settings,
          ...result.lines,
          result.passed
            ? "It passed, so it joins the lab's next full retest (once a quarter). If it survives that, it can take a council seat in shadow: graded every day, never sent as an alert. Paper only."
            : "It failed, so nothing changes. Try a variation with /rule.",
        ].join("\n"),
      ),
    );
    console.log(`Tested rule #${num}: ${result.passed ? "passed" : "failed"}.`);
  }
  if (swarmOn) await runSwarm(ledger, ai, await loadGroups(), desk, now);
}

const SWARM_DAY = "swarm:lastDay";
const swarmRanToday = (ledger: Ledger, now: Date) =>
  ledger.getState(SWARM_DAY) === now.toISOString().slice(0, 10);

/**
 * The nightly strategy swarm (off unless ai.swarm.enabled): the AI drafts new rules, the lab tests each,
 * and only a rule that passes is kept and sent to your phone. Everything tried is remembered so the swarm
 * learns from what failed. Once a night, inside its own monthly limit.
 */
async function runSwarm(
  ledger: Ledger,
  ai: AiDesk,
  groups: Awaited<ReturnType<typeof labGroups>>,
  desk: ButtonDesk,
  now: Date,
): Promise<void> {
  if (groups.length === 0) return;
  ledger.setState(SWARM_DAY, now.toISOString().slice(0, 10));
  const allowance = Math.min(ai.settings.swarm?.rulesPerNight ?? 8, testsLeft(ledger, "swarm", now));
  if (allowance === 0) {
    console.log("Strategy swarm: this month's test allowance is used.");
    return;
  }
  const drafts = await draftRules(swarmTried(ledger), allowance, {
    create: ai.caller("swarm"),
    model: ai.settings.model,
    budget: ai.budget("swarm"),
  });
  const tried: TriedRule[] = [];
  const found: string[] = [];
  for (const draft of drafts) {
    const num = nextRuleNum(ledger);
    const recipe = customRecipe(draft, num, "swarm-rule");
    const result = testRule(recipe, groups, ledger);
    noteTest(ledger, "swarm", now);
    tried.push({
      summary: draft.summary,
      verdict: result.passed ? "passed" : "failed",
      why: result.lines.join(" ").slice(0, 200),
    });
    if (!result.passed) continue;
    saveRule(ledger, {
      num,
      text: draft.summary,
      draft,
      recipeId: recipe.id,
      testedAt: now.toISOString(),
      verdict: "passed",
      lines: result.lines,
      source: "swarm",
    });
    found.push(`#${num}: ${draft.summary}\n${result.lines.join("\n")}`);
  }
  noteSwarmTried(ledger, tried);
  console.log(`Strategy swarm: ${drafts.length} drafted, ${found.length} passed.`);
  if (found.length)
    await phone.send("strategy swarm", () =>
      desk.bot.send(
        desk.chatId,
        [
          `The strategy swarm tested ${drafts.length} new rules tonight; ${found.length} passed the lab:`,
          ...found,
          "They join the lab's next full retest (once a quarter). Those that survive it can take a council seat in shadow: graded every day, never sent as an alert. Paper only.",
        ].join("\n\n"),
      ),
    );
}

/** Reruns an idea's setup on the bars saved with it and compares the plan with the one logged. */
function replayIdea(ledger: Ledger, id: string | undefined): number {
  if (!id) {
    console.log("Usage: npm run desk -- replay <idea id>, e.g. 2026-12-14:AAPL:rico-breakout-long@1a2b3c4d");
    return 2;
  }
  const snap = ledger.snapshot(id);
  const logged = ledger.proposal(id);
  if (!snap || !logged) {
    console.log(`No saved bars for ${id}: bars are kept for alerts and council picks from this version on.`);
    return 1;
  }
  const again = runSetup(logged.symbol, snap.bars, snap.recipe);
  const fields = ["entryLow", "entryHigh", "stop", "target1", "target2"] as const;
  console.log(
    `${id}: ${snap.bars.length} bars saved ${snap.createdAt.slice(0, 16).replace("T", " ")} UTC, from ${snap.bars[0]?.date} to ${snap.bars.at(-1)?.date}; recipe ${snap.recipe.name}.`,
  );
  if (!again) {
    console.log("The rule does not fire on these bars any more: the code changed since. Logged plan kept.");
    return 1;
  }
  const diff = fields.filter((f) => Math.abs(again[f] - logged[f]) > 0.005);
  for (const f of fields)
    console.log(`  ${f.padEnd(9)} logged ${logged[f].toFixed(2)}  replayed ${again[f].toFixed(2)}`);
  console.log(
    diff.length
      ? `Differs in ${diff.join(", ")}: the code changed since.`
      : "Same plan: the idea replays exactly.",
  );
  return diff.length ? 1 : 0;
}

/** The weekly research scout: new repositories and papers, listed for you, never added by itself. */
async function runScout(ledger: Ledger): Promise<ScoutLead[]> {
  const token = process.env.GITHUB_TOKEN;
  const { leads, errors } = await scout(ledger, token ? { token } : {});
  for (const e of errors) console.error(`  scout: ${e}`);
  for (const l of leads) console.log(`  ${l.source}: ${l.title} (${l.note}) ${l.url}`);
  console.log(`Scout: ${leads.length} new leads.`);
  const desk = buttonDesk(ledger);
  if (desk) await phone.send("scout", () => desk.bot.send(desk.chatId, scoutText(leads)));
  return leads;
}

/**
 * The week's AI notes, quiet without a key: each specialist on its own book (records, challengers, any
 * Doctor diagnosis, its voting record), then the Chief's memo over all of it and your taps (phone only).
 */
async function weeklyNotes(
  ledger: Ledger,
  config: DeskConfig,
  recipes: Recipe[],
  ai: AiDesk,
  changes: readonly LeagueChange[],
  leads: readonly ScoutLead[],
): Promise<void> {
  const desk = buttonDesk(ledger);
  const record = voteRecord(ledger);
  const recordLines = [...record.map(voteRecordLine), ...weightLines(record)];
  console.log(`\nDESK VOTES (how each specialist's votes did):\n${recordLines.join("\n")}`);
  if (!ai.hasKey) return;
  const briefs = specialistBriefs(ledger, recipes);
  const found = diagnoses(ledger);
  const notes: string[] = [...recordLines];
  for (const seat of SPECIALISTS) {
    const mine = recipes.filter((r) => ownerOf(r) === seat).map((r) => r.id);
    const facts = [
      briefs[seat] ?? "",
      ...Object.values(found)
        .filter((d) => mine.includes(d.recipeId))
        .map((d) => `Doctor: ${d.summary}.`),
      ...changes
        .filter((c) => mine.includes(c.recipeId))
        .map((c) => `League: ${c.name} ${c.action}: ${c.reason}`),
    ].join("\n");
    const note = await bookNote(ai, seat, facts);
    if (!note) continue;
    notes.push(note);
    console.log(`\n${note}`);
    if (desk) await phone.send(`${seat} note`, () => desk.bot.send(desk.chatId, note));
  }
  const since = shiftDays(new Date().toISOString().slice(0, 10), -7);
  notes.push(`${leads.length} scout leads this week`, ...tapRows(ledger, config, since));
  const health = chiefHealth({
    ledger,
    config,
    recipes,
    tickets: ledger.tickets(),
    spy: await spyBars(config),
    ai,
  });
  const memo = await chiefMemo(ai, health, changes, notes);
  if (!memo) return;
  console.log(`\n${memo}`);
  if (desk) await phone.send("chief memo", () => desk.bot.send(desk.chatId, memo));
}

/** Your taps this week against how each idea did. Private: it goes into the Chief's memo, phone only. */
function tapRows(ledger: Ledger, config: DeskConfig, since: string): string[] {
  return ledger
    .graded({ alertedOnly: true })
    .filter((g) => g.worst.tradeDate >= since)
    .map((g) => {
      const tap = ledger.userAction(`alert:${g.proposal.id}`);
      const mine = !tap
        ? autoTakeOn(config)
          ? "no tap (counted as taken)"
          : "no tap"
        : tap.action === "paper_trade"
          ? "paper traded"
          : "passed";
      return `Tap: ${g.proposal.symbol} ${g.proposal.side}: you ${mine}; the idea ${g.worst.status}, ${g.worst.r.toFixed(2)}R`;
    });
}

/** Each specialist's book in numbers, and its voting record: what it sees before a debate or a note. */
function specialistBriefs(ledger: Ledger, recipes: readonly Recipe[]): Briefs {
  const graded = ledger.graded();
  const record = new Map(voteRecord(ledger, graded).map((v) => [v.seat, voteRecordLine(v)]));
  const briefs: Briefs = {};
  for (const seat of SPECIALISTS) {
    const lines = recipes
      .filter((r) => r.status !== "retired" && ownerOf(r) === seat)
      .map((r) => {
        const rs = graded
          .filter((g) => g.proposal.recipeId === r.id && g.worst.fill !== null)
          .map((g) => g.worst.r);
        const avg = rs.length ? rs.reduce((x, y) => x + y, 0) / rs.length : null;
        return `${r.name} (${r.status}${isBenched(ledger, r.id) ? ", benched" : ""}, hold ${r.genes.holdDays ?? 1}): ${avg === null ? "no graded trades" : `${avg >= 0 ? "+" : ""}${avg.toFixed(2)}R over ${rs.length}`}`;
      });
    briefs[seat] = [
      `Your strategies:\n${lines.join("\n") || "(none active)"}`,
      `Your votes: ${record.get(seat)}`,
    ].join("\n");
  }
  return briefs;
}

/**
 * The desk debate on a batch of alerts, when the key is set and today's debates aren't used up: every
 * specialist votes on every idea, and each alert gets the tally. The votes are kept and scored.
 */
async function withDebate(ledger: Ledger, alerts: Alert[], ai: AiDesk | null): Promise<Alert[]> {
  if (!ai?.hasKey || ai.overBudget() || alerts.length === 0) return alerts;
  if (!takeDebateSlot(ledger, ai.settings.debatesPerDay ?? 4)) return alerts;
  const recipes = leagueRecipes(loadRecipes(), ledger);
  const byId = new Map(recipes.map((r) => [r.id, r]));
  const ideas: DebateIdea[] = alerts.flatMap((a) => {
    const p = ledger.proposal(a.proposalId);
    if (!p) return [];
    const r = byId.get(p.recipeId);
    const owner: Specialist = ownerOf({
      name: r?.name ?? (p.recipeId.split("@")[0] as string),
      genes: r?.genes ?? { side: p.side },
    });
    return [{ proposalId: p.id, symbol: p.symbol, side: p.side, owner, text: a.text }];
  });
  const votes = await debate(ai, ideas, specialistBriefs(ledger, recipes));
  saveVotes(ledger, votes);
  // The weights in force, in today's market mood (flow/scorecards.ts).
  const weights = weightsFor(ledger, moodToday(ledger)?.label);
  console.log(`Desk debate: ${votes.length} votes on ${ideas.length} ideas.`);
  return alerts.map((a) => {
    const idea = ideas.find((i) => i.proposalId === a.proposalId);
    const line = idea ? voteLine(votes, idea, weights) : null;
    return line ? { ...a, text: `${a.text}\n${line}` } : a;
  });
}

/** The AI seats, read from config; every one stays quiet until ANTHROPIC_API_KEY is set. */
function aiDesk(ledger: Ledger, config: DeskConfig): AiDesk {
  return new AiDesk({
    ledger,
    settings: aiSettings(config),
    apiKey: process.env.ANTHROPIC_API_KEY || undefined,
  });
}

/**
 * The Chief's check after each run: the desk's health in the log, and each new problem sent to your
 * phone once. It never stops a run: a failed check is only reported.
 */
async function chief(ledger: Ledger, config: DeskConfig, recipes: Recipe[], warn = true): Promise<void> {
  try {
    const ai = aiDesk(ledger, config);
    const health = chiefHealth({
      ledger,
      config,
      recipes,
      tickets: ledger.tickets(),
      spy: await spyBars(config),
      ai,
    });
    console.log(healthLine(health));
    // Each problem once while it lasts, and the month's AI spend once at 50% and once at 80%. A warning
    // counts as sent only once it reached the phone; a failed send turns the run red and is tried again.
    if (warn) {
      const desk = buttonDesk(ledger);
      await sendWarnings(
        ledger,
        health,
        ai,
        desk ? (text) => phone.must("chief warnings", () => desk.bot.send(desk.chatId, text)) : null,
      ).catch(() => undefined);
    }
  } catch (error) {
    console.error(`  chief: ${(error as Error).message}`);
  }
}

/** The saved AI questions and answers, newest first. Refused on GitHub: its logs for this repo are public. */
function answers(ledger: Ledger, days: number): void {
  if (process.env.GITHUB_ACTIONS)
    throw new ConfigError("answers only runs on your own computer: GitHub's logs for this repo are public");
  if (!(days > 0)) throw new ConfigError("--days must be a number above 0");
  const saved = ledger.aiAnswers(new Date(Date.now() - days * 86_400_000).toISOString());
  console.log(`Saved AI answers, last ${days} days: ${saved.length}`);
  for (const a of saved) {
    const title = SEATS[a.seat as keyof typeof SEATS]?.title ?? a.seat;
    console.log(`\n=== ${a.at.slice(0, 16).replace("T", " ")} UTC, ${title} (${a.model})`);
    if (a.problem) console.log(`PROBLEM: ${a.problem}`);
    console.log(`ASKED:\n${a.question}\nANSWERED:\n${a.answer || "(nothing came back)"}`);
  }
}

/** The ten seats, on or off, with the month's spend and what a month would cost at the set prices. */
function team(ledger: Ledger, config: DeskConfig): void {
  const ai = aiDesk(ledger, config);
  const estimate = estimateMonthly(ai.settings);
  const spend = monthSpend(ledger);
  table(
    ["Agent", "Job", "When", "On", "Est. $/month"],
    SEAT_NAMES.map((s) => [
      SEATS[s].title,
      SEATS[s].job,
      SEATS[s].when,
      ai.seatOn(s) ? "yes" : "no",
      `$${estimate.bySeat[s].toFixed(2)}`,
    ]),
  );
  console.log(
    `\nModel ${ai.settings.model}. Estimate: about $${estimate.total.toFixed(2)} a month; budget cap $${ai.settings.monthlyBudgetUsd}; spent this month $${spend.total.toFixed(2)} over ${spend.calls} calls.`,
  );
  if (!ai.hasKey) console.log("All ten AI seats are off: add the ANTHROPIC_API_KEY secret to turn them on.");
}

/**
 * Each alert with the strategy panel's count (free, code) and, for a stock, its recent SEC filings (free,
 * needs SEC_CONTACT_EMAIL). A failed lookup leaves the alert as it was.
 */
async function withFilings(ledger: Ledger, config: DeskConfig, alerts: readonly Alert[]): Promise<Alert[]> {
  const get = config.filings ? secGetter() : null;
  const since = shiftDays(new Date().toISOString().slice(0, 10), -(config.filings?.lookbackDays ?? 3));
  const all = ledger.proposals();
  const catalysts = loadCatalysts(newYorkNow().date);
  const out: Alert[] = [];
  for (const alert of alerts) {
    const proposal = ledger.proposal(alert.proposalId);
    const lines = proposal ? [panelLine(all, proposal)] : [];
    const insiders = proposal ? insiderLine(catalysts?.symbols[proposal.symbol]) : null;
    if (insiders) lines.push(insiders);
    if (get && proposal && /^[A-Z.]{1,6}$/.test(proposal.symbol)) {
      try {
        const found = await recentFilings(proposal.symbol, since, { ledger, get });
        if (found.line) lines.push(found.line);
      } catch (error) {
        console.error(`  filings: ${(error as Error).message}`);
      }
    }
    out.push(lines.length ? { ...alert, text: `${alert.text}\n${lines.join("\n")}` } : alert);
  }
  return out;
}

/** The paper engine, on Alpaca minute bars when the free data keys are set, else on daily bars. */
/** The paper engine for any run, at the harsh costs (exec/paperCosts.ts). */
function paperAdapter(config: DeskConfig, ledger: Ledger): PaperAdapter {
  const keys = alpacaKeys();
  return harshPaperAdapter(config, ledger, keys ? alpacaMinutes(keys) : null);
}

/** The bot and your chat, or null when phone alerts aren't set up. */
/** Answers /ask questions and pings watched stocks whose score moved (flow/stockChecks.ts). */
async function stockChecks(ledger: Ledger, config: DeskConfig, desk: ButtonDesk | null): Promise<void> {
  // Watch pings are new ideas: none while the taps are unread. The checks wait for the next run.
  if (tapsUnread) return;
  try {
    const run = await runStockChecks({
      ledger,
      config,
      recipes: leagueRecipes(loadRecipes(), ledger),
      bars: (symbol) => data().provider.dailyBars(symbol),
      send: desk ? (text) => phone.must("stock check", () => desk.bot.send(desk.chatId, text)) : null,
    });
    const total =
      run.answered.length +
      run.failed.length +
      run.pinged.length +
      run.held.length +
      run.quiet.length +
      run.stopped.length;
    if (total === 0) return;
    // Actions logs are public: there, say how many and nothing about which stocks.
    if (process.env.GITHUB_ACTIONS)
      console.log(
        `Stock checks: ${run.answered.length} answered, ${run.failed.length} failed, ${run.pinged.length} watch pings, ${run.held.length} held by the limit, ${run.quiet.length} kept for the morning list, ${run.stopped.length} stopped by the kill switch.`,
      );
    else
      console.log(
        `Stock checks: answered ${run.answered.join(" ") || "none"}; failed ${run.failed.join(" ") || "none"}; pinged ${run.pinged.join(" ") || "none"}; held by the limit ${run.held.join(" ") || "none"}; kept for the morning list ${run.quiet.join(" ") || "none"}; stopped ${run.stopped.join(" ") || "none"}.`,
      );
  } catch (error) {
    console.error(`  stock checks: ${(error as Error).message}`);
  }
}

/**
 * A run that started too late sends no ideas. It still logs your taps (a kill switch above all). A late
 * morning scan also tells you on the phone, since no morning list will come, unless today's other scan
 * slot already ran, or today's morning list already went out (then nothing is lost, and the run is not marked late). In quiet hours the note
 * waits for the next morning list instead of waking you.
 */
async function refuseLate(
  ledger: Ledger,
  config: DeskConfig,
  command: string,
  trigger: Trigger,
  why: string,
): Promise<void> {
  const desk = buttonDesk(ledger);
  await logTaps(desk);
  const ran = command === "scan" ? sameDaySlot(ledger, command, trigger) : null;
  if (ran) {
    console.log(
      `Late copy, nothing lost: ${why} The ${ran.toISOString().slice(11, 16)} UTC scan already ran today.`,
    );
    return;
  }
  // A scan run by hand (or by anything else) may have sent today's morning list already: then this late
  // copy loses nothing, and a warning on the phone would only be noise.
  if (command === "scan" && morningListSent(ledger, trigger)) {
    console.log(`Late copy, nothing lost: ${why} Today's morning list already went to the phone.`);
    return;
  }
  console.log(`Late run: ${why}`);
  if (command !== "scan" || !desk) return;
  const note = `⏰ ${why}\nThe desk's clock is running late. The cloud timer in desk/broker/CLOUD.md starts the scans on time.`;
  if (isQuietTime(wallClock(new Date(), config.timezone))) {
    const day = trigger.slot ? ` (the ${trigger.slot.toISOString().slice(0, 10)} scan)` : "";
    holdLateNote(ledger, `⏰ ${why.replace(/\.$/, "")}${day}.`);
    console.log("Late-scan note kept for the next morning list: quiet hours.");
    return;
  }
  await phone.send("late-scan note", () => desk.bot.send(desk.chatId, note));
}

/**
 * Logs the taps and replies waiting (a kill switch above all) before a run does anything else, and
 * prints how many failed with why. Never stops the run.
 */
async function logTaps(desk: ButtonDesk | null): Promise<void> {
  if (!desk) return;
  const { lines, unread } = await readTaps(desk);
  if (unread) {
    // A Kill switch tap may be waiting unread: this run sends no new ideas, and ends red.
    tapsUnread = unread;
    console.error(`  Phone: could not read taps: ${unread}. Watch-only: no new ideas go out this run.`);
    process.exitCode = 1;
    return;
  }
  const failed = tapFailures(lines);
  // Actions logs are public: there, counts and errors only, nothing about which alerts.
  if (process.env.GITHUB_ACTIONS)
    console.log(`Phone: handled ${lines.length - failed.length} taps and replies, ${failed.length} failed.`);
  else for (const line of lines) if (!failed.includes(line)) console.log(`Phone: ${line}`);
  for (const line of failed) console.error(`  Phone: ${line}`);
}

/**
 * Why this run could not read your taps, or null. While set, nothing new goes to the phone: no alerts,
 * no watch pings, no opening check, no swing alerts. Today's unsent alerts wait for the next run, which
 * reads the taps first (and drops them if a kill was waiting). Exit cues for open trades still go.
 */
let tapsUnread: string | null = null;

/** Why a side scan (crypto, futures) must send nothing: your taps could not be read. */
const tapsStop = () => (tapsUnread ? "your taps could not be read" : null);

function buttonDesk(ledger: Ledger): ButtonDesk | null {
  const token = telegramToken();
  const chatId = telegramChatId();
  return token && chatId ? { ledger, bot: new Telegram(token), chatId } : null;
}

function botOrExplain(): Telegram {
  const token = telegramToken();
  if (!token) throw new ConfigError("TELEGRAM_BOT_TOKEN is not set. Put the token from @BotFather in .env.");
  return new Telegram(token);
}

/** Answers taps fast for a while, with no ledger: see notify/quickTaps.ts. */
async function quickTaps(minutes: string | undefined, killFlag?: string, killSeen?: string): Promise<number> {
  const bot = botOrExplain();
  const chatId = telegramChatId();
  if (!chatId)
    throw new ConfigError('TELEGRAM_CHAT_ID is not set. Run "npm run desk -- telegram chat-id" first.');
  const span = Number(minutes ?? 350);
  if (!Number.isFinite(span) || span <= 0 || span > 355)
    throw new ConfigError("--minutes must be between 1 and 355 (a GitHub job stops at 6 hours).");
  const until = new Date(Date.now() + span * 60_000);
  console.log(`Answering taps within seconds until ${until.toISOString().slice(11, 16)} UTC.`);
  let killed = false;
  const handed = new Set(
    killSeen && existsSync(killSeen) ? readFileSync(killSeen, "utf8").split("\n").filter(Boolean) : [],
  );
  const stopAtKill = killFlag
    ? (key: string) => {
        mkdirSync(dirname(killFlag), { recursive: true });
        writeFileSync(killFlag, `${JSON.stringify({ kill: true, at: new Date().toISOString() })}\n`);
        if (killSeen) appendFileSync(killSeen, `${key}\n`);
        killed = true;
      }
    : undefined;
  const answered = await answerTapsQuickly({
    bot,
    chatId,
    until,
    handed,
    ...(stopAtKill && { stopAtKill }),
  });
  // Actions logs are public: a count, nothing about which alerts.
  console.log(`Answered ${answered} taps. The desk's runs log them.`);
  if (killed) console.log(`Kill switch tapped: wrote ${killFlag} for the IBKR bridge.`);
  return 0;
}

async function telegramChatIdCommand(send: boolean): Promise<number> {
  const bot = botOrExplain();
  const name = await bot.botName();
  if (send) {
    const n = await tellChatIds(bot);
    if (n === 0) {
      console.log(`${name} has no messages yet. Send it any message (like "hi"), then run this again.`);
      return 1;
    }
    console.log(`${name} sent its chat ID to each of the ${n} chat(s) that messaged it. Check Telegram.`);
    return 0;
  }
  const chats = await bot.recentChats();
  if (chats.length === 0) {
    console.log(`${name} has no messages yet. Open Telegram, send ${name} any message (like "hi"),`);
    console.log('then run this again within a day. (Stop "telegram listen" first: it reads them.)');
    return 1;
  }
  console.log(`Chats that messaged ${name} (newest last):`);
  for (const c of chats) console.log(`  ${String(c.id).padEnd(14)} ${c.name} [${c.type}]`);
  const mine = chats.at(-1) as (typeof chats)[number];
  console.log(`
Add this line to .env (use another ID above if that isn't you):`);
  console.log(`TELEGRAM_CHAT_ID=${mine.id}`);
  return 0;
}

/**
 * After grading: post scores, the weekly refit of the score's weights, and a review of each new
 * outlier, with a short note on the phone linking to it. A failure here never stops the review run.
 */
async function scoreAndReview(ledger: Ledger, config: DeskConfig): Promise<Review[]> {
  try {
    const today = new Date().toISOString().slice(0, 10);
    const spy = await data()
      .provider.dailyBars("SPY")
      .catch(() => null);
    const reviews = await scoreGraded(ledger, config, spy, (symbol) => data().provider.dailyBars(symbol));
    const refit = refitIfDue(ledger, today);
    if (refit) console.log(refitLine(refit));
    for (const r of reviews)
      console.log(`Outlier: ${r.title} (${r.pre.toFixed(2)} before, ${r.post.toFixed(2)} after).`);
    return reviews;
  } catch (error) {
    console.error(`  score: ${(error as Error).message}`);
    return [];
  }
}

/** True when this idea's alert counts as taken: Paper trade it, or no tap with auto-take on. */
function tookIt(ledger: Ledger, config: DeskConfig, p: ProposalRow): boolean {
  const alert = ledger.alertsFor(p.basedOn).find((a) => a.proposalId === p.id);
  return alert ? takenOnPaper(ledger, alert.id, config) : false;
}

/**
 * A follow-up for an alert that hit its target or stop: a small green or orange card with a short
 * caption and the Open card button. If the card can't be drawn or sent, the plain text goes instead.
 */
async function sendFollowUp(
  desk: ButtonDesk,
  proposal: ProposalRow,
  worst: Outcome,
  text: string,
  base: string | null,
): Promise<void> {
  const caption = followCaption(proposal, worst);
  try {
    if (!caption) throw new Error("no caption");
    const png = followPng({
      symbol: proposal.symbol,
      side: proposal.side,
      kind: worst.status === "stop" ? "stop" : "target",
      r: worst.r,
      fill: worst.fill,
      exit: worst.exit,
      day: dayLabel(worst.tradeDate),
    });
    const link = linkRow(base ? cardLink(base, proposal.id) : null, false);
    await desk.bot.sendPhoto(desk.chatId, png, caption, link.length ? link : undefined, true);
    return;
  } catch {
    // Fall through to plain text.
  }
  await phone.send("follow-up", () => desk.bot.send(desk.chatId, text));
}

/** A test card and caption: SPY's real recent bars with made-up levels around the last close, marked TEST. */
async function testCard(ledger: Ledger, config: DeskConfig): Promise<{ card: Uint8Array; fancy: Fancy }> {
  const bars = await tauric.dailyBars("SPY");
  const last = bars.at(-1);
  if (!last) throw new Error("no SPY bars");
  const c = last.close;
  const entryLow = c * 1.001;
  const entryHigh = c * 1.003;
  const stop = c * 0.995;
  const risk = (entryLow + entryHigh) / 2 - stop;
  const proposal = {
    id: "test",
    runId: "test",
    recipeId: "test",
    agent: "rico",
    symbol: "SPY",
    side: "long" as const,
    basedOn: last.date,
    entryLow,
    entryHigh,
    stop,
    target1: (entryLow + entryHigh) / 2 + 2 * risk,
    target2: (entryLow + entryHigh) / 2 + 3 * risk,
    atr: 0,
    lastClose: c,
    avgVolume: 0,
    score: 0,
    why: "A test alert with made-up levels. Nothing here is a real idea.",
  };
  const input = cardInput(ledger, config, proposal, bars, true);
  return { card: cardPng(input), fancy: fancyOf(ledger, input, proposal) };
}

async function telegram(sub: string | undefined, ledger: Ledger, config: DeskConfig): Promise<number> {
  if (sub !== "test" && sub !== "listen" && sub !== "check")
    throw new ConfigError("usage: npm run desk -- telegram <chat-id|test|listen|check|quick>");
  const bot = botOrExplain();
  const chatId = telegramChatId();
  if (!chatId)
    throw new ConfigError('TELEGRAM_CHAT_ID is not set. Run "npm run desk -- telegram chat-id" first.');
  const name = await bot.botName();
  const desk: ButtonDesk = { ledger, bot, chatId };
  if (sub === "test") {
    let card: Uint8Array | null = null;
    let fancy: Fancy | null = null;
    try {
      ({ card, fancy } = await testCard(ledger, config));
    } catch (error) {
      console.error(`  No chart card (${(error as Error).message}); sending the test as text.`);
    }
    await sendAlert(desk, TEST_ALERT_ID, TEST_ALERT, card, fancy);
    console.log(
      `Test alert${card ? " with its chart card" : ""} sent from ${name} to chat ${chatId}. Check your phone.`,
    );
    console.log('Run "npm run desk -- telegram listen" to try its buttons; taps on it change nothing.');
    return 0;
  }
  if (sub === "check") {
    const lines = await handleUpdates(desk);
    const failed = tapFailures(lines);
    // Actions logs are public: there, say how many and nothing about what.
    if (!process.env.GITHUB_ACTIONS) for (const line of lines) if (!failed.includes(line)) console.log(line);
    for (const line of failed) console.error(`  Phone: ${line}`);
    console.log(
      lines.length
        ? `Handled ${lines.length - failed.length} taps and replies, ${failed.length} failed.`
        : "No taps waiting.",
    );
    await stockChecks(ledger, config, { ledger, bot, chatId });
    await testRules(ledger, config, desk);
    const keys = alpacaKeys();
    if (keys) await runOpeningCheck(ledger, { ledger, bot, chatId }, keys);
    return 0;
  }
  // Ctrl+C stops it at any point: each tap is saved as it's handled, so nothing is lost or repeated.
  console.log(`Listening for taps on ${name}. Leave this running; Ctrl+C stops it.`);
  let failures = 0;
  for (;;) {
    try {
      for (const line of await handleUpdates(desk, 50))
        console.log(`${new Date().toLocaleTimeString()}  ${line}`);
      failures = 0;
    } catch (error) {
      failures++;
      console.error(`  telegram: ${(error as Error).message}`);
      // Back off up to a minute so a network outage doesn't spin.
      await new Promise((r) => setTimeout(r, Math.min(60, 5 * failures) * 1000));
    }
  }
}

async function runReview(ledger: Ledger, config: DeskConfig, recipes: Recipe[]): Promise<void> {
  const desk = buttonDesk(ledger);
  // The evening run grades the day; it logs taps too, so none waits until the morning.
  await logTaps(desk);
  const runId = ledger.startRun("review");
  const keys = alpacaKeys();
  const minutes = keys ? remembered(alpacaMinutes(keys, patient())) : null;
  const result = await review(ledger, config, data().provider, new Date(), minutes, holdsOf(recipes));
  for (const e of result.skipped) console.error(`  data: ${e}`);
  const execution = await settleTickets(ledger, harshPaperAdapter(config, ledger, minutes), data().provider);
  for (const e of execution.skipped) if (!result.skipped.includes(e)) console.error(`  data: ${e}`);
  if (result.graded.length === 0 && execution.settled.length === 0) console.log("Nothing new to grade.");
  saveGateVerdicts(ledger, config, await spyBars(config));
  ledger.finishRun(
    runId,
    result.graded.length === 0 && execution.settled.length === 0
      ? "ran: nothing new to grade yet"
      : `${result.graded.length} ideas graded, ${execution.settled.length} paper tickets settled`,
  );
  printSettled(execution);
  printGraded(
    result.graded.map((g) => ({
      symbol: g.proposal.symbol,
      side: g.proposal.side,
      status: g.proposal.status,
      o: g.worst,
    })),
  );
  // A short follow-up for each alert that hit its target or stop today.
  const base = appUrl();
  const followUps = result.graded
    .filter((g) => g.proposal.status === "alerted")
    .map((g) => ({ g, text: followUp(g.proposal, g.worst, base ? cardLink(base, g.proposal.id) : null) }))
    .filter((f): f is { g: (typeof result.graded)[number]; text: string } => f.text !== null);
  // One buzz in the evening: a card for each trade you took, everything else in one results message.
  const evening = new Outbox();
  const card = dayScorecard(
    result.graded
      .filter((g) => g.proposal.status === "alerted")
      .map((g) => ({ p: g.proposal, worst: g.worst, taken: tookIt(ledger, config, g.proposal) })),
  );
  if (card) evening.add(card);
  const report = monthReport(
    ledger,
    await data()
      .provider.dailyBars("SPY")
      .catch(() => null),
  );
  if (report) evening.add(report.text);
  const freeze = freezeStatus(config, ledger.recentRuns(5000));
  if (freeze) evening.add(freezeLine(freeze));
  const wait = await waitOpenTest(ledger, config, recipes, result.graded, minutes);
  if (wait) evening.add(html(wait));
  for (const { g, text } of followUps) {
    console.log(text.split("\n")[0]);
    if (!desk) continue;
    if (tookIt(ledger, config, g.proposal)) await sendFollowUp(desk, g.proposal, g.worst, text, base);
    else evening.add(followCaption(g.proposal, g.worst) ?? html(text));
  }
  const fresh = await scoreAndReview(ledger, config);
  // Reviews an earlier evening message failed to deliver go again with tonight's.
  const reviews = [...unsentReviews(ledger, new Date(), new Set(fresh.map((r) => r.proposalId))), ...fresh];
  for (const r of reviews) {
    const link = base ? reviewLink(base, r.proposalId) : null;
    evening.add(`${reviewNote(r)}${link ? `\n<a href="${html(link)}">📖 Full review</a>` : ""}`);
  }
  if (result.halted)
    console.log(`\nHALTED: the paper account fell ${config.risk.drawdownHaltPct}% from its high.`);
  if (result.graded.length) {
    const ids = new Set(result.graded.map((g) => g.proposal.id));
    const recap = await recapNote(
      aiDesk(ledger, config),
      ledger.graded({}).filter((g) => ids.has(g.proposal.id)),
    );
    if (recap) {
      console.log(`\n${recap}`);
      evening.add(html(recap));
    }
  }
  if (desk) {
    const sent = await phone.send("evening results", () =>
      evening.flush(
        "🌙 <b>Today's results</b> · paper only",
        (t) => desk.bot.send(desk.chatId, t, { html: true }),
        true,
      ),
    );
    if (sent) {
      for (const r of reviews) ledger.markReviewSent(r.proposalId);
      // The month's card counts as sent only once it reached the phone; else the next review tries again.
      if (report) markMonthCardSent(ledger, report.month);
    }
  }
  await secCatalysts(ledger, config);
  await afterCloseSwings(ledger, config, recipes, desk);
}

/**
 * The wait-for-8:05 test (flow/waitOpen.ts): each day trade graded today, graded again with no entry
 * before 10:05 New York. A trade whose minute prices can't be read is tried again on later evenings.
 * Shadow only. Returns the running comparison line, or null.
 */
async function waitOpenTest(
  ledger: Ledger,
  config: DeskConfig,
  recipes: Recipe[],
  graded: readonly { proposal: ProposalRow; worst: Outcome }[],
  minutes: MinuteBarsProvider | null,
): Promise<string | null> {
  const dropped = dropTightStops(ledger, config.risk.minStopPct);
  if (dropped) console.log(`Wait test: dropped ${dropped} cash-fund trades with a stop only cents away.`);
  if (!minutes) return null;
  const holdOf = holdsOf(recipes);
  const owed = missedWaits(ledger);
  const today = new Set(graded.map((g) => g.proposal.id));
  const again = Object.keys(owed).length
    ? ledger.graded().filter((g) => g.proposal.id in owed && !today.has(g.proposal.id))
    : [];
  const missed: Record<string, string> = {};
  for (const { proposal: p, worst } of [...again, ...graded]) {
    if (!(spottedIntraday(p.id) || holdOf(p.recipeId) === 1)) continue;
    // A stop only cents away (a cash-like fund) makes the cost alone several R: it says nothing about waiting.
    if (stopTooTight(p.side === "long" ? p.entryHigh : p.entryLow, p.stop, config.risk.minStopPct)) continue;
    const session = worst.tradeDate;
    try {
      const from = spottedIntraday(p.id) ? new Date(p.createdAt).getTime() : 0;
      const bars = (await minutes.minuteBars(p.symbol, session)).filter(
        (m) => new Date(m.t).getTime() >= from,
      );
      if (bars.length === 0) continue;
      const outBy = zonedInstant(session, outByFor(session, config.outBy, config.timezone), config.timezone);
      // Both copies on minutes: an intraday idea's own grade already is; a morning plan's is regraded.
      const deskR = spottedIntraday(p.id) ? worst.r : openR(p.id, p, bars, session, outBy, config.costs);
      saveWait(ledger, p.id, deskR, waitR(p.id, p, bars, session, outBy, config.costs));
    } catch (error) {
      missed[p.id] = session;
      console.error(`  wait test: ${(error as Error).message}`);
    }
  }
  saveMissedWaits(ledger, missed);
  const waiting = Object.keys(missed).length;
  if (waiting)
    console.log(`Wait test: ${waiting} trades had no prices tonight and are tried again tomorrow.`);
  const line = waitLine(waitRecord(ledger));
  if (line) console.log(line);
  return line;
}

/**
 * The monthly report card (report/monthCard.ts), once, on the first evening of a new month: last month's
 * code-only ideas, AI-debated ideas and top picks against SPY. Saved for the app too.
 */
function monthReport(ledger: Ledger, spy: Bar[] | null): { text: string; month: string } | null {
  const month = lastMonth(newYorkNow().date);
  if (monthCardSent(ledger, month)) return null;
  const card = monthCard(
    month,
    ledger.graded({ alertedOnly: true }).map((g) => ({ p: g.proposal, worst: g.worst })),
    new Set(Object.keys(allVotes(ledger))),
    new Set(Object.values(topPicks(ledger))),
    spy,
  );
  ledger.setState("monthcard:last", JSON.stringify(card));
  return { text: monthCardText(card), month };
}

/** Insider trades and estimated earnings dates for the watch list and recent ideas (data/catalysts.ts). */
async function secCatalysts(ledger: Ledger, config: DeskConfig): Promise<void> {
  const get = secGetter();
  if (!get) {
    console.log("SEC catalysts: no SEC_CONTACT_EMAIL, so none this run.");
    return;
  }
  const today = newYorkNow().date;
  const since = shiftDays(today, -5);
  const recent = ledger
    .proposals()
    .filter((p) => p.basedOn >= since)
    .sort((a, b) => b.score - a.score)
    .map((p) => p.symbol);
  try {
    const note = await refreshCatalysts({ ledger, symbols: [...config.watchlist, ...recent], get, today });
    console.log(`SEC catalysts: ${note}.`);
  } catch (error) {
    console.error(`  SEC catalysts: ${(error as Error).message}`);
  }
}

/**
 * The after-close swing alerts (flow/swing.ts): the swing recipes on today's finished bar, each approved
 * idea sent with its bracket ticket. Both evening review runs call it; the second finds nothing new.
 */
async function afterCloseSwings(
  ledger: Ledger,
  config: DeskConfig,
  recipes: Recipe[],
  desk: ButtonDesk | null,
): Promise<void> {
  if (tapsUnread) {
    console.log("Swing alerts: skipped, your taps could not be read. The second review run tries again.");
    return;
  }
  try {
    const wide = await widen(ledger, config);
    const result = await swingScan({ ledger, config: wide, recipes, provider: data().provider });
    if (!result.session) {
      console.log(`Swing alerts: skipped (${result.notes.join("; ") || "nothing to scan"}).`);
      return;
    }
    for (const n of result.notes) console.error(`  swing: ${n}`);
    console.log(
      `Swing alerts: ${result.alerts.length} sent, ${result.skipped.length} held back (${result.alerts.map((a) => `${a.proposal.symbol} ${a.proposal.side} ${a.holdDays}d`).join(", ") || "none"}).`,
    );
    const catalysts = loadCatalysts(result.session);
    for (const a of result.alerts) {
      const insiders = insiderLine(catalysts?.symbols[a.proposal.symbol]);
      const text = insiders ? `${a.text}\n${insiders}` : a.text;
      if (!desk) {
        console.log(`\n${text}`);
        continue;
      }
      try {
        let fancy: Fancy | null = null;
        try {
          const stored = ledger.proposal(a.proposal.id);
          if (stored)
            preFor(
              ledger,
              config,
              stored,
              await data()
                .provider.dailyBars("SPY")
                .catch(() => null),
            );
          const input = cardInput(
            ledger,
            config,
            a.proposal,
            await data().provider.dailyBars(a.proposal.symbol),
          );
          fancy = fancyTake(config, fancyOf(ledger, input, a.proposal, `Swing · up to ${a.holdDays} days`));
        } catch (error) {
          console.error(`  swing: ${a.proposal.symbol}: plain caption (${(error as Error).message})`);
        }
        // Counted in the phone log: a swing alert that fails turns the review red. It is not sent again
        // (the next morning list only takes alerts made since that day's midnight).
        await phone.send("swing alert", () =>
          sendAlert(
            desk,
            `alert:${a.proposal.id}`,
            withTakeLine(config, phoneText(ledger, a.proposal.id, text)),
            null,
            fancy,
          ),
        );
      } catch (error) {
        console.error(`  swing: ${a.proposal.symbol}: ${(error as Error).message}`);
      }
    }
  } catch (error) {
    if (!(error instanceof DataError)) throw error;
    console.error(`  swing: ${error.message}`);
  }
}

const OUTCOME_WORDS: Record<Outcome["status"], string> = {
  no_fill: "not filled",
  expired: "expired: opened past the entry range",
  stop: "stopped out",
  target1: "first target, rest out",
  target2: "both targets",
  close: "out at the close",
};

function printGraded(rows: { symbol: string; side: string; status: string; o: Outcome }[]): void {
  if (rows.length === 0) return;
  console.log("Graded:");
  for (const { symbol, side, status, o } of rows) {
    const money = o.fill === null ? "" : `  ${fmtR(o.r)}  ${fmtMoney(o.pnl)}`;
    const tag = status === "alerted" ? "" : ` [${status}]`;
    console.log(
      `  ${o.tradeDate} ${symbol.padEnd(6)} ${side.padEnd(5)} ${OUTCOME_WORDS[o.status]}${money}${tag}`,
    );
  }
}

function journal(ledger: Ledger, config: DeskConfig, days: number): void {
  const graded = ledger.graded();
  const sessions = [...new Set(graded.map((g) => g.worst.tradeDate))].sort().slice(-days);
  console.log(`Paper journal: last ${sessions.length} graded sessions\n`);
  const rows = graded
    .filter((g) => sessions.includes(g.worst.tradeDate))
    .map((g) => [
      g.worst.tradeDate,
      g.proposal.symbol,
      g.proposal.side,
      g.proposal.status,
      OUTCOME_WORDS[g.worst.status],
      g.worst.fill === null ? "" : fmtR(g.worst.r),
      g.best && g.best.fill !== null ? fmtR(g.best.r) : "",
      g.alerted ? fmtMoney(g.worst.pnl) : "",
      g.alerted ? yourTap(ledger, config, g.proposal.id) : "",
    ]);
  if (rows.length)
    table(
      ["Session", "Symbol", "Side", "Idea", "Outcome", "R", "Best case R", "Paper P&L", "You"],
      rows,
      5,
      [8],
    );
  else console.log("Nothing graded yet. Alerts are graded the morning after their session.");

  const alerted = graded.filter((g) => g.alerted);
  const vetoed = graded.filter((g) => g.proposal.status === "vetoed");
  if (alerted.length) {
    const taps = alerted.map((g) => ledger.userAction(`alert:${g.proposal.id}`));
    const took = taps.filter((t) => t?.action === "paper_trade").length;
    const passed = taps.filter((t) => t?.action === "pass").length;
    console.log(
      `\nYour taps: ${took} paper traded, ${passed} passed, ${alerted.length - took - passed} not answered${autoTakeOn(config) ? " (counted as taken)" : ""}, of ${alerted.length} alerts.`,
    );
  }
  console.log("");
  printSummary("Alerts (what you would have traded)", summarize(alerted.map((g) => g.worst)));
  if (vetoed.length) {
    const s = summarize(vetoed.map((g) => g.worst));
    console.log(
      `\nIdeas the Risk Desk turned down would have averaged ${fmtR(s.avgR)} over ${s.filled} fills.`,
    );
  }
  const open = ledger.ungraded();
  if (open.length) console.log(`\n${open.length} ideas wait for their session to finish.`);
  const st = deskState(ledger, config, "");
  console.log(`\nPaper account: ${fmtMoney(st.equity)} (started at ${fmtMoney(config.account.size)})`);
}

function yourTap(ledger: Ledger, config: DeskConfig, proposalId: string): string {
  const tap = ledger.userAction(`alert:${proposalId}`);
  if (!tap) return autoTakeOn(config) ? "no tap (counted as taken)" : "no tap";
  if (tap.action === "paper_trade") return "paper traded";
  return tap.note ? `passed: ${tap.note}` : "passed";
}

let dataSource: { batch: BatchDailyBars | null; provider: DailyBarsProvider } | null = null;

/**
 * Daily prices for scans, grades and the paper engine: Alpaca first when its free keys are set (it
 * loads hundreds of symbols a call, and has crypto), Tauric for anything Alpaca can't answer.
 */
function data(): { batch: BatchDailyBars | null; provider: DailyBarsProvider } {
  if (!dataSource) {
    const keys = alpacaKeys();
    const batch = keys ? alpacaDaily(keys) : null;
    dataSource = { batch, provider: batch ? withFallback(batch, tauric) : tauric };
  }
  return dataSource;
}

/** The config to scan with: its watch list widened to every liquid US stock when that's on. */
async function widen(ledger: Ledger, config: DeskConfig): Promise<DeskConfig> {
  // The earnings calendar, once a day; the scan runs on without it.
  const earnings = await refreshEarnings(ledger, {
    key: process.env.ALPHAVANTAGE_API_KEY || undefined,
    get: budgeted(ledger, "earnings", earningsFetch),
  });
  const avNote = avBudgetNote(ledger);
  if (avNote) console.log(avNote);
  console.log(`Earnings blackout: ${earnings.note}.`);
  const { batch } = data();
  const { symbols, note } = await scanSymbols(ledger, config, batch);
  console.log(`Universe: ${note}.`);
  if (batch && symbols.length > config.watchlist.length) {
    try {
      await batch.prefetch(symbols, historyStart());
    } catch (error) {
      if (!(error instanceof DataError)) throw error;
      console.error(`  data: batch prices failed (${error.message}); fetching one symbol at a time`);
    }
  }
  return { ...config, watchlist: symbols };
}

/** The daily crypto scan: grades first, then the pairs, each idea sent as plain text (no buttons). */
async function crypto(ledger: Ledger, config: DeskConfig, recipes: Recipe[]): Promise<void> {
  if (!config.crypto) {
    console.log('Crypto is off: add a "crypto" section to desk/config/desk.json.');
    return;
  }
  // Taps first, as before any new idea: a Kill tapped in the evening stops tonight's ideas.
  await logTaps(buttonDesk(ledger));
  await sideReport(
    ledger,
    "Crypto",
    await cryptoScan({ ledger, config, recipes, provider: data().provider, stopped: tapsStop() }),
  );
}

/** The futures and commodities scan, through ETF stand-ins; same shape as crypto. */
async function futures(ledger: Ledger, config: DeskConfig, recipes: Recipe[]): Promise<void> {
  if (!config.futures) {
    console.log('Futures are off: add a "futures" section to desk/config/desk.json.');
    return;
  }
  await logTaps(buttonDesk(ledger));
  await sideReport(
    ledger,
    "Futures and commodities",
    await futuresScan({ ledger, config, recipes, provider: data().provider, stopped: tapsStop() }),
  );
}

async function sideReport(ledger: Ledger, label: string, result: SideResult): Promise<void> {
  for (const e of result.dataErrors) console.error(`  data: ${e}`);
  printGraded(
    result.review.graded.map((g) => ({
      symbol: g.proposal.symbol,
      side: g.proposal.side,
      status: g.proposal.status,
      o: g.worst,
    })),
  );
  if (!result.day) {
    // Not one symbol had a bar: a broken data source, not a quiet day. The run ends red.
    console.log(`No prices, so no ${label.toLowerCase()} scan.`);
    noteDataOutage(ledger, `${label.toLowerCase()} scan`, result.dataErrors);
    process.exitCode = 1;
    return;
  }
  noteDataOutage(ledger, `${label.toLowerCase()} scan`, null);
  if (result.stopped) console.log(`${label} ideas are logged but not sent: ${result.stopped}.`);
  console.log(
    `${label}, day after ${result.day}: ${result.ideas.length} ideas, ${result.logged} logged only, ${result.repeats} already logged${result.tooTight ? `, ${result.tooTight} left out (stop too close)` : ""}.`,
  );
  const c = result.council;
  if (c)
    console.log(
      c.held
        ? `${label} council: held today (${c.held}).`
        : `${label} council: ${c.voting} of ${c.members} members voting, ${c.memberIdeas} solo ideas and ${c.logged} picks logged in shadow.`,
    );
  const desk = buttonDesk(ledger);
  for (const idea of result.ideas) {
    console.log(`\n${idea.text}`);
    if (!desk) continue;
    await phone.send(`${label.toLowerCase()} idea`, () => desk.bot.send(desk.chatId, idea.text));
  }
}

/** The benchmark's daily bars for the money gate, or null when they can't be fetched. */
async function spyBars(config: DeskConfig): Promise<Bar[] | null> {
  try {
    return await data().provider.dailyBars(config.regime?.symbol ?? "SPY");
  } catch (error) {
    if (!(error instanceof DataError)) throw error;
    return null;
  }
}

function status(ledger: Ledger, config: DeskConfig, spy: Bar[] | null): void {
  const st = deskState(ledger, config, "");
  const stop = deskStop(st, config);
  const r = config.risk;
  console.log(`Paper account ${fmtMoney(st.equity)}, high ${fmtMoney(st.peakEquity)}`);
  console.log(`Kill switch: ${st.killSwitch ? "ON" : "off"}; drawdown halt: ${st.halted ? "ON" : "off"}`);
  console.log(
    `Today: P&L ${fmtMoney(st.pnlToday)}, losses ${st.lossesToday} of ${r.maxLossesPerDay}; this week: ${fmtMoney(st.pnlThisWeek)}`,
  );
  console.log(
    `Limits: ${r.riskPerTradePct}% risk a trade, daily stop ${r.dailyStopPct}%, weekly stop ${r.weeklyStopPct}%, ` +
      `${r.maxAlertsPerDay} alerts a day, ${r.drawdownHaltPct}% drawdown halt`,
  );
  console.log(stop ? `Desk is WATCH-ONLY: ${stop}` : "Desk is live (paper alerts only).");
  const changes = ledger.safetyLog().slice(-5);
  if (changes.length) {
    console.log("Kill switch and halt changes (latest 5):");
    for (const e of changes)
      console.log(`  ${e.at.slice(0, 16).replace("T", " ")} UTC, from ${e.source}: ${e.change}`);
  }
  console.log(gateLine(gateScore(ledger.tickets(), config, spy)));
}

const RESULT_WORDS: Record<TicketResult["status"], string> = {
  no_fill: "not filled",
  expired: "expired",
  stop: "hit stop",
  target1: "target 1, rest out",
  target2: "both targets",
  close: "out at time stop",
};

function printSettled(execution: SettleResult): void {
  for (const r of execution.settled) {
    const symbol = r.ticketId.split(":")[2] ?? r.ticketId;
    const money = r.fill === null ? "" : `, ${fmtR(r.r)}, ${fmtMoney(r.pnl)}`;
    console.log(`  paper ticket ${r.tradeDate} ${symbol.padEnd(6)} ${RESULT_WORDS[r.status]}${money}`);
  }
  if (execution.cancelled.length)
    console.log(`  ${execution.cancelled.length} paper tickets cancelled by the kill switch`);
}

function gateLine(g: GateScore): string {
  const vs =
    g.returnPct === null
      ? ""
      : `, return ${g.returnPct}% vs SPY ${g.spyReturnPct === null ? "unknown" : `${g.spyReturnPct}%`}`;
  const head = `Money gate: ${g.trades} of ${g.needed} filled paper trades, average ${fmtR(g.avgR)}, P&L ${fmtMoney(g.pnl)}, drawdown ${g.maxDrawdownPct}%${vs}`;
  return g.passed
    ? `${head}. PASSED: ready to talk about small real money, placed by hand.`
    : `${head}. Still needs: ${g.missing.join("; ")}.`;
}

function listTickets(ledger: Ledger, config: DeskConfig, spy: Bar[] | null): void {
  const rows = ledger.tickets();
  if (rows.length === 0) console.log("No paper tickets yet. Each alert files one.");
  else
    table(
      [
        "Session after",
        "Symbol",
        "Side",
        "Qty",
        "Entry",
        "Stop",
        "Targets",
        "State",
        "Fill",
        "Exit",
        "R",
        "P&L",
      ],
      rows.map(({ ticket: t, state, result: r, note }) => [
        t.timeLimit.after,
        t.symbol,
        t.action === "buy" ? "buy" : "short",
        String(t.quantity),
        `${t.entry.low.toFixed(2)}-${t.entry.high.toFixed(2)}`,
        t.stop.toFixed(2),
        t.targets.map((x) => x.price.toFixed(2)).join(" / "),
        r
          ? RESULT_WORDS[r.status]
          : state === "cancelled"
            ? `cancelled${note ? ` (${note})` : ""}`
            : "working",
        r?.fill == null ? "-" : r.fill.toFixed(2),
        r?.exit == null ? "-" : r.exit.toFixed(2),
        r ? fmtR(r.r) : "-",
        r ? fmtMoney(r.pnl) : "-",
      ]),
      2,
    );
  console.log(`\n${gateLine(gateScore(rows, config, spy))}`);
  console.log(
    "Tickets are paper only: the paper engine fills them against real prices. No broker gets them.",
  );
  printMyFills(ledger, rows);
}

/** Your own fills beside the paper engine's, per share. Here only: never on the public dashboard. */
function printMyFills(ledger: Ledger, rows: readonly TicketRow[]): void {
  const all = ledger.myFills();
  const fills = all.filter(isRealFill);
  const ibkrPaper = all.length - fills.length;
  if (ibkrPaper) console.log(`\n${ibkrPaper} IBKR paper fills are kept apart from your own trades.`);
  if (fills.length === 0) return;
  const byAlert = new Map(rows.map((r) => [r.ticket.alertId, r]));
  const px = (x: number | null | undefined) => (x == null ? "-" : x.toFixed(2));
  console.log("\nYour own fills (private), against the paper engine's:");
  table(
    ["Symbol", "Side", "Paper in", "You in", "Paper out", "You out", "You vs paper, a share"],
    fills.map((f) => {
      const row = byAlert.get(f.alertId);
      const dir = row?.ticket.side === "short" ? -1 : 1;
      const paper = row?.result;
      const diff =
        paper?.fill != null && paper.exit != null && f.exit !== null
          ? dir * (f.exit - f.entry) - dir * (paper.exit - paper.fill)
          : null;
      return [
        row?.ticket.symbol ?? f.alertId,
        row?.ticket.side ?? "-",
        px(paper?.fill),
        px(f.entry),
        px(paper?.exit),
        px(f.exit),
        diff === null ? "-" : `${diff >= 0 ? "+" : "-"}$${Math.abs(diff).toFixed(2)}`,
      ];
    }),
    2,
  );
}

function listRecipes(ledger: Ledger, recipes: Recipe[]): void {
  const rows = recipes.map((r) => {
    const rec = recipeRecord(ledger, r.id);
    const t = rec.lastTrial;
    return [
      r.name,
      r.status,
      r.id.split("@")[1] ?? "",
      String(rec.graded),
      rec.grade ?? "-",
      t ? `${fmtR(t.avgR)} (${t.trades})` : "not run",
      String(ledger.trials(r.id).length),
    ];
  });
  table(["Recipe", "Status", "Genes", "Graded alerts", "Grade", "Last backtest (trades)", "Trials"], rows, 2);
  console.log(
    `\nTrial ledger: ${ledger.trials().length} backtests in all. Recipe files are in desk/recipes/.`,
  );
  console.log(`Graded alerts are forward results only; a grade needs ${MIN_GRADED} of them.`);
}

main().then(
  (code) => {
    // Keep a failure a command already flagged (no market data, an alert not sent): a plain "return 0"
    // must not turn the run green, or the workflow and the health monitor never hear of it. Any failed
    // phone send turns the run red too, here at the very end, after its work is done and saved.
    const failed = phone.summary();
    if (failed) console.error(failed);
    // A data server that stalled: the run stopped early and must not look green.
    const stalled = dataStall();
    if (stalled) console.error(`Data: ${stalled}.`);
    process.exitCode = Math.max(Number(process.exitCode ?? 0) || 0, code, failed || stalled ? 1 : 0);
  },
  (error: unknown) => {
    console.error(`Error: ${(error as Error).message}`);
    process.exitCode = error instanceof ConfigError ? 2 : 1;
  },
);
