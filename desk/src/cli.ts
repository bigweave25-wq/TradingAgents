#!/usr/bin/env node
// The AI stock desk (blueprint.md, part 1): alerts with entry, stop and target, a paper journal, and a
// lab. It never trades: you place every order yourself.
import { join } from "node:path";
import { parseArgs } from "node:util";
import { dayLabel } from "./core/clock.ts";
import { ConfigError, DESK_ROOT, loadConfig, loadRecipes } from "./core/config.ts";
import { Ledger } from "./core/db.ts";
import { fmtMoney, fmtR, printSummary, table } from "./core/report.ts";
import type { DeskConfig, Outcome, Recipe } from "./core/types.ts";
import { tauric } from "./data/tauric.ts";
import { morningScan } from "./flow/morning.ts";
import { MIN_GRADED, recipeRecord } from "./flow/record.ts";
import { review } from "./flow/review.ts";
import { deskState } from "./flow/state.ts";
import { backtest, shiftDays } from "./lab/backtest.ts";
import { summarize } from "./lab/stats.ts";
import { TEST_ALERT, Telegram, telegramChatId, telegramToken } from "./notify/telegram.ts";
import { deskStop } from "./risk/riskDesk.ts";

const USAGE = `Usage: npm run desk -- <command> [options]

Each morning:
  scan        grade finished ideas, then scan the watch list and send today's alerts
Paper journal:
  review      grade logged ideas whose session has finished
  journal     every alert and idea with its outcome, and the scoreboard
  status      the paper account, today's limits and the kill switch
Lab:
  recipes     the playbooks: champions (send alerts), challengers (shadow), retired
  backtest    replay recipes over past prices and record each run in the trial ledger
Phone alerts (Telegram):
  telegram chat-id   find your chat ID: message your bot first, then run this
  telegram test      send a test alert to TELEGRAM_CHAT_ID
Safety:
  kill        kill switch: stop all alerts until "resume"
  resume      clear the kill switch and the drawdown halt

Options:
  --db <file>          ledger (default desk/data/desk.db)
  --days <n>           journal: last n sessions (default 10)
  --recipe <name>      backtest: one recipe (default: all champions and challengers)
  --years <n>          backtest: years of history (default 3)
  --from, --to <date>  backtest: a window instead of --years
  --symbols <A,B>      backtest: other symbols than the watch list
  --trades <file.csv>  backtest: write every graded trade

Needs TAURIC_API_KEY; phone alerts need TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID. The desk only reads market data; it has no way to place an order.`;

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
      help: { type: "boolean", short: "h" },
    },
  });
  const command = positionals[0];
  if (values.help || !command) {
    console.log(USAGE);
    return command || values.help ? 0 : 2;
  }
  if (command === "telegram") return telegram(positionals[1]);
  const config = loadConfig();
  const recipes = loadRecipes();
  const ledger = new Ledger(values.db ?? join(DESK_ROOT, "data", "desk.db"));
  try {
    switch (command) {
      case "scan":
        await scan(ledger, config, recipes);
        return 0;
      case "review":
        await runReview(ledger, config);
        return 0;
      case "journal":
        journal(ledger, config, Number(values.days ?? 10));
        return 0;
      case "status":
        status(ledger, config);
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
      case "kill":
        ledger.setState("kill_switch", "on");
        console.log('Kill switch on: no alerts until you run "resume".');
        return 0;
      case "resume":
        ledger.setState("kill_switch", "off");
        ledger.setState("halted", "off");
        console.log("Kill switch off and drawdown halt cleared. Alerts resume at the next scan.");
        return 0;
      default:
        throw new ConfigError(`unknown command "${command}"\n\n${USAGE}`);
    }
  } finally {
    ledger.close();
  }
}

async function scan(ledger: Ledger, config: DeskConfig, recipes: Recipe[]): Promise<void> {
  console.log(
    `Scanning ${config.watchlist.length} symbols with ${recipes.filter((r) => r.status !== "retired").length} recipes...`,
  );
  const result = await morningScan({
    ledger,
    config,
    recipes,
    provider: tauric,
    alertsDir: join(DESK_ROOT, "data", "alerts"),
  });
  printGraded(
    result.review.graded.map((g) => ({
      symbol: g.proposal.symbol,
      side: g.proposal.side,
      status: g.proposal.status,
      o: g.worst,
    })),
  );
  if (result.review.halted)
    console.log(
      `\nHALTED: the paper account fell ${config.risk.drawdownHaltPct}% from its high. Run "resume" after a review.`,
    );
  for (const e of result.dataErrors) console.error(`  data: ${e}`);
  if (!result.session) {
    console.log("\nNo market data, so no scan.");
    return;
  }
  console.log(`\nSession after ${dayLabel(result.session)}:`);
  if (result.watchOnly)
    console.log(`WATCH-ONLY: ${result.watchOnly}. Ideas are logged and graded, but none is sent.`);
  for (const alert of result.alerts) console.log(`\n${alert.text}`);
  if (result.alerts.length === 0 && !result.watchOnly) console.log("No alerts this morning.");
  if (result.vetoed.length) {
    console.log("\nTurned down by the Risk Desk:");
    for (const v of result.vetoed)
      console.log(`  ${v.proposal.symbol} ${v.proposal.side}: ${v.reasons.join("; ")}`);
  }
  const notes = [
    result.shadow ? `${result.shadow} challenger ideas logged in shadow` : "",
    result.repeats ? `${result.repeats} ideas already logged by an earlier scan` : "",
  ].filter(Boolean);
  if (notes.length) console.log(`\n${notes.join("; ")}.`);
  if (result.alertFile) console.log(`Alerts saved to ${result.alertFile}`);
  if (result.alerts.length) await pushAlerts(result.alerts.map((a) => a.text));
}

/** Sends the morning's alerts to your phone when Telegram is set up. A failed send never stops the scan. */
async function pushAlerts(texts: string[]): Promise<void> {
  const token = telegramToken();
  const chatId = telegramChatId();
  if (!token || !chatId) {
    console.log("Phone alerts are off: set TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID in .env.");
    return;
  }
  const bot = new Telegram(token);
  let sent = 0;
  for (const text of texts) {
    try {
      await bot.send(chatId, text);
      sent++;
    } catch (error) {
      console.error(`  telegram: ${(error as Error).message}`);
    }
  }
  console.log(`Sent ${sent} of ${texts.length} alerts to Telegram.`);
}

async function telegram(sub: string | undefined): Promise<number> {
  const token = telegramToken();
  if (!token) throw new ConfigError("TELEGRAM_BOT_TOKEN is not set. Put the token from @BotFather in .env.");
  const bot = new Telegram(token);
  const name = await bot.botName();
  if (sub === "chat-id") {
    const chats = await bot.recentChats();
    if (chats.length === 0) {
      console.log(`${name} has no messages yet. Open Telegram, send ${name} any message (like "hi"),`);
      console.log("then run this again within a day.");
      return 1;
    }
    console.log(`Chats that messaged ${name} (newest last):`);
    for (const c of chats) console.log(`  ${String(c.id).padEnd(14)} ${c.name} [${c.type}]`);
    const mine = chats.at(-1) as (typeof chats)[number];
    console.log(`\nAdd this line to .env (use another ID above if that isn't you):`);
    console.log(`TELEGRAM_CHAT_ID=${mine.id}`);
    return 0;
  }
  if (sub === "test") {
    const chatId = telegramChatId();
    if (!chatId)
      throw new ConfigError('TELEGRAM_CHAT_ID is not set. Run "npm run desk -- telegram chat-id" first.');
    await bot.send(chatId, TEST_ALERT);
    console.log(`Test alert sent from ${name} to chat ${chatId}. Check your phone.`);
    return 0;
  }
  throw new ConfigError("usage: npm run desk -- telegram <chat-id|test>");
}

async function runReview(ledger: Ledger, config: DeskConfig): Promise<void> {
  const result = await review(ledger, config, tauric);
  for (const e of result.skipped) console.error(`  data: ${e}`);
  if (result.graded.length === 0) console.log("Nothing new to grade.");
  printGraded(
    result.graded.map((g) => ({
      symbol: g.proposal.symbol,
      side: g.proposal.side,
      status: g.proposal.status,
      o: g.worst,
    })),
  );
  if (result.halted)
    console.log(`\nHALTED: the paper account fell ${config.risk.drawdownHaltPct}% from its high.`);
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
    ]);
  if (rows.length)
    table(["Session", "Symbol", "Side", "Idea", "Outcome", "R", "Best case R", "Paper P&L"], rows, 5);
  else console.log("Nothing graded yet. Alerts are graded the morning after their session.");

  const alerted = graded.filter((g) => g.alerted);
  const vetoed = graded.filter((g) => g.proposal.status === "vetoed");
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

function status(ledger: Ledger, config: DeskConfig): void {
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
    process.exitCode = code;
  },
  (error: unknown) => {
    console.error(`Error: ${(error as Error).message}`);
    process.exitCode = error instanceof ConfigError ? 2 : 1;
  },
);
