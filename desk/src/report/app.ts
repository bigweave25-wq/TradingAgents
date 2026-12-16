import type { MonthCard } from "./monthCard.ts";
// The phone app's data: app.json, published beside the dashboard on GitHub Pages and read by the
// installable web app in desk/app/. The repository is public, so this holds only what the desk computes
// from market data: no taps, pass notes, chat IDs, real fills or keys. Paper only; nothing is ordered.

import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { QUANT_RECIPE, type QuantStats, type QuantSummary } from "../agents/quinn.ts";
import { type Bucket, bucketOf } from "../core/buckets.ts";
import { earlyClose, isTradingDay, nextTradingDay, outByFor } from "../core/calendar.ts";
import { newYorkNow } from "../core/clock.ts";
import { DESK_ROOT } from "../core/config.ts";
import type { GradedRow, ProposalRow, TicketRow } from "../core/db.ts";
import type { Bar, DeskConfig, Outcome, Verdict } from "../core/types.ts";
import { gateScore } from "../exec/engine.ts";
import { WATCH } from "../flow/watchList.ts";
import { scoreRank } from "../notify/plain.ts";
import type { JournalFeed } from "./journal.ts";
import type { AppScoreboard } from "./scoreboard.ts";

/** Minutes before the out-by time that new ideas stop (the intraday scan's last run). */
export const CUTOFF_BEFORE_OUT_MIN = 30;
/** Stats stay hidden until this many alerts are graded, so a few trades don't read as a record. */
export const MIN_GRADED_FOR_STATS = 10;
/** At most this many ideas on the Today screen. */
export const TODAY_MAX = 5;

export type AppStatus = "Waiting" | "Target hit" | "Stopped out" | "Closed at time stop" | "Never filled";

export interface AppIdea {
  id: string;
  symbol: string;
  side: "long" | "short";
  agent: string;
  /** 0 to 10, to two places: the trade score it was alerted with (older ideas: its setup's rank). */
  score: number;
  /** 0 to 10 once graded: how the trade actually went. */
  post: number | null;
  /** Set when the result was far from what the score expected: see its review. */
  outlier: "missed" | "beat" | null;
  buyLow: number;
  buyHigh: number;
  target: number;
  target2: number;
  stop: number;
  reason: string;
  /** Ivan's case against, when he gave one. */
  against: string | null;
  status: AppStatus;
  /** Result in R once graded. */
  r: number | null;
  session: string;
  /** Recent daily bars for the small chart, oldest first: [date, open, high, low, close]. */
  bars: [string, number, number, number, number][];
  /** The day's top pick (flow/topPick.ts): the morning list's highest trade score, for a same-day hold. */
  top: boolean;
}

export interface AppAgent {
  name: string;
  about: string;
  graded: number;
  winRate: number | null;
  avgR: number | null;
  /** Running total in R, one point per graded trade, for the small trend line. */
  trend: number[];
}

export interface AppStrategy {
  name: string;
  graded: number;
  avgR: number | null;
  winRate: number | null;
  /** Running total in R, one point per graded trade, for the record card's trend line. */
  trend: number[];
  /** Years with a positive total, of the years with trades. */
  yearsUp: number;
  years: number;
}

export interface AppFeed {
  updated_at: string;
  /** The Chief's check: when the desk should next have run, and any problems it found. */
  health: { nextUpdateBy: string; problems: string[] } | null;
  cutoff: { session: string; time: string; zone: string; label: string };
  market: string | null;
  limits: { alertsPerDay: number; riskPerTradePct: number };
  today: AppIdea[];
  recent: AppIdea[];
  agents: AppAgent[];
  strategies: AppStrategy[];
  score: {
    graded: number;
    gate: { done: number; target: number };
    showStats: boolean;
    winRate: number | null;
    avgR: number | null;
    deskPct: number | null;
    spyPct: number | null;
    /** The paper account against SPY, one point per day a morning trade settled: [date, desk %, SPY %]. */
    curve: [string, number, number | null][];
  };
  lesson: string | null;
  /** Last month's report card: code-only vs AI-debated vs top pick vs SPY (aggregates only). */
  monthCard: MonthCard | null;
  /** The journal, reviews, calibration, stats, run log and lessons learned. */
  journal: JournalFeed | null;
  /** The watch list's ping rules. Which stocks are asked about or watched stays in Telegram: this file is public. */
  watch: AppWatch;
  /** The market mood today and where each champion and seat does best and worst (report/moods.ts). */
  moods: { today: string | null; lines: string[] } | null;
  /** The strategy scoreboard, in shadow (report/scoreboard.ts): tier counts and a ranking, aggregates only. */
  scoreboard: AppScoreboard | null;
  /**
   * Quinn, the quant desk: its formula's status and honest numbers (walk-forward, holdout, Monte Carlo,
   * random picks, as desk/quant measured them) and the desk's own grades of its picks. Aggregates only,
   * never a ticker. Null until the morning scan has read a picks file.
   */
  quant: AppQuant | null;
}

export interface AppQuant {
  version: number;
  status: string;
  trainedThrough: string;
  stats: QuantStats | null;
  /** The desk's own grades of the quant picks (shadow and alerted), worst case. */
  desk: { graded: number; avgR: number | null; winRate: number | null };
}

export interface AppWatch {
  moveBy: number;
  maxPerDay: number;
  max: number;
}

/** One line on each desk member, for the How it's doing screen. */
export const AGENT_ABOUT: Record<string, string> = {
  rico: "Rico hunts breakouts and pullbacks on liquid stocks: patient, rule-bound, cuts losers fast.",
  quinn:
    "Quinn, the quant desk, ranks the whole market with a formula that must prove every change on data it never saw.",
  mo: "Mo scouts moonshots from Reddit buzz and short interest: high risk, small size on purpose.",
  hank: "Hank reads the market's mood from SPY and tilts the desk with the trend.",
  ivan: "Ivan argues the case against every alert, so nothing goes out unchallenged.",
};

export function appStatus(worst: Outcome | null): AppStatus {
  if (!worst) return "Waiting";
  switch (worst.status) {
    case "target1":
    case "target2":
      return "Target hit";
    case "stop":
      return "Stopped out";
    case "close":
      return "Closed at time stop";
    case "expired":
    case "no_fill":
      return "Never filled";
  }
}

/** HH:MM minus some minutes. */
function minus(hhmm: string, minutes: number): string {
  const [h, m] = hhmm.split(":").map(Number) as [number, number];
  const t = h * 60 + m - minutes;
  return `${String(Math.floor(t / 60)).padStart(2, "0")}:${String(t % 60).padStart(2, "0")}`;
}

const round2 = (x: number) => Math.round(x * 100) / 100;

/** The running total of a list, rounded. */
function running(rs: readonly number[]): number[] {
  const out: number[] = [];
  let sum = 0;
  for (const r of rs) {
    sum += r;
    out.push(round2(sum));
  }
  return out;
}

function stats(rows: readonly GradedRow[]) {
  const filled = rows.filter((g) => g.worst.fill !== null);
  const rs = filled.map((g) => g.worst.r);
  return {
    graded: filled.length,
    winRate: rs.length ? round2(rs.filter((r) => r > 0).length / rs.length) : null,
    avgR: rs.length ? round2(rs.reduce((a, b) => a + b, 0) / rs.length) : null,
    trend: running(rs),
  };
}

export interface AppInput {
  ideas: readonly ProposalRow[];
  graded: readonly GradedRow[];
  tickets: readonly TicketRow[];
  config: DeskConfig;
  spy: readonly Bar[] | null;
  /** Ivan's verdicts, for the case against. */
  ivan: readonly Verdict[];
  /** The trend dial's line, e.g. "SPY uptrend: longs first (...)". */
  market: string | null;
  /** Recent bars for the ideas shown, by symbol. */
  bars: ReadonlyMap<string, readonly Bar[]>;
  journal?: JournalFeed | null;
  /** From the Chief (agents/chief.ts). */
  health?: { nextUpdateBy: string; problems: readonly string[] } | null;
  /** Each session's top pick, by date (flow/topPick.ts). */
  topPicks?: Readonly<Record<string, string>>;
  /** Last month's report card (report/monthCard.ts). */
  monthCard?: MonthCard | null;
  /** The quant desk's latest numbers, as the morning scan saved them (agents/quinn.ts). */
  quant?: QuantSummary | null;
  /** Results by market mood, in words (report/moods.ts). Aggregates only. */
  moods?: { today: string | null; lines: readonly string[] } | null;
  /** The scoreboard card (report/scoreboard.ts), or null when it is off or has not run. */
  scoreboard?: AppScoreboard | null;
  /** Ids of the swing alerts sent (flow/swing.ts): saved as shadow ideas, but sent to you all the same. */
  swingIds?: readonly string[];
  now?: Date;
}

const DAY_BUCKETS: ReadonlySet<Bucket> = new Set(["core", "intraday"]);

/** The session the app's Today is about (New York): today until the close, then the next trading day. */
export function sessionNow(now: Date): string {
  const ny = newYorkNow(now);
  const close = earlyClose(ny.date) ? 13 * 60 : 16 * 60;
  return isTradingDay(ny.date) && ny.minutes < close ? ny.date : nextTradingDay(ny.date);
}

export function appFeed(input: AppInput): AppFeed {
  const { config } = input;
  const now = input.now ?? new Date();
  const gradedById = new Map(input.graded.map((g) => [g.proposal.id, g]));
  const against = new Map(
    input.ivan.filter((v) => v.kind !== "approve").map((v) => [v.proposalId, v.reason]),
  );
  const scores = input.ideas.map((p) => p.score);
  const rank = (s: number) => scoreRank(scores, s);
  const entries = new Map((input.journal?.entries ?? []).map((e) => [e.id, e]));
  const topIds = new Set(Object.values(input.topPicks ?? {}));
  const toIdea = (p: ProposalRow): AppIdea => {
    const g = gradedById.get(p.id);
    const bars = (input.bars.get(p.symbol) ?? []).filter((b) => b.date <= p.basedOn).slice(-40);
    return {
      id: p.id,
      symbol: p.symbol,
      side: p.side,
      agent: p.agent,
      score: entries.get(p.id)?.pre ?? rank(p.score),
      post: entries.get(p.id)?.post ?? null,
      outlier: entries.get(p.id)?.outlier ?? null,
      buyLow: p.entryLow,
      buyHigh: p.entryHigh,
      target: p.target1,
      target2: p.target2,
      stop: p.stop,
      reason: p.why,
      against: against.get(p.id) ?? null,
      status: appStatus(g?.worst ?? null),
      r: g && g.worst.fill !== null ? round2(g.worst.r) : null,
      session: nextTradingDay(p.basedOn),
      bars: bars.map((b) => [b.date, b.open, b.high, b.low, b.close]),
      top: topIds.has(p.id),
    };
  };
  // Every alert sent, swing alerts included (they keep their own record), so each card link opens.
  const swings = new Set(input.swingIds ?? []);
  const alerts = input.ideas.filter((p) => p.status === "alerted" || swings.has(p.id));
  // Today: the morning plans and intraday ideas for the session that is on now (or next, after the
  // close). Moonshots, crypto, futures and swings go under Earlier with the rest.
  const session = sessionNow(now);
  const today = alerts
    .filter(
      (p) => !swings.has(p.id) && DAY_BUCKETS.has(bucketOf(p.id)) && nextTradingDay(p.basedOn) === session,
    )
    .sort((a, b) => Number(topIds.has(b.id)) - Number(topIds.has(a.id)) || b.score - a.score)
    .slice(0, TODAY_MAX);
  const shown = new Set(today.map((p) => p.id));
  const recent = alerts
    .filter((p) => !shown.has(p.id))
    .sort((a, b) => b.basedOn.localeCompare(a.basedOn))
    .slice(0, 20);
  const outBy = outByFor(session, config.outBy, config.timezone);

  const graded = input.graded.filter((g) => g.alerted);
  const byAgent = new Map<string, GradedRow[]>();
  for (const g of graded) byAgent.set(g.proposal.agent, [...(byAgent.get(g.proposal.agent) ?? []), g]);
  const agents = [...byAgent].map(([name, rows]) => ({
    name,
    about: AGENT_ABOUT[name] ?? `${name} is a member of the desk.`,
    ...stats(rows),
  }));

  const byRecipe = new Map<string, GradedRow[]>();
  for (const g of graded)
    byRecipe.set(g.proposal.recipeId, [...(byRecipe.get(g.proposal.recipeId) ?? []), g]);
  const strategies = [...byRecipe]
    .map(([name, rows]) => {
      const years = new Map<string, number>();
      for (const g of rows)
        if (g.worst.fill !== null)
          years.set(
            g.worst.tradeDate.slice(0, 4),
            (years.get(g.worst.tradeDate.slice(0, 4)) ?? 0) + g.worst.r,
          );
      const s = stats(rows);
      return {
        name,
        graded: s.graded,
        avgR: s.avgR,
        winRate: s.winRate,
        trend: s.trend,
        yearsUp: [...years.values()].filter((r) => r > 0).length,
        years: years.size,
      };
    })
    .sort((a, b) => (b.avgR ?? -99) - (a.avgR ?? -99));

  const all = stats(graded);
  const gate = gateScore(input.tickets, config, input.spy);
  const showStats = all.graded >= MIN_GRADED_FOR_STATS;
  return {
    updated_at: now.toISOString(),
    cutoff: {
      session,
      time: minus(outBy, CUTOFF_BEFORE_OUT_MIN),
      zone: config.timezone,
      label: config.timezoneLabel,
    },
    market: input.market,
    limits: { alertsPerDay: config.risk.maxAlertsPerDay, riskPerTradePct: config.risk.riskPerTradePct },
    today: today.map(toIdea),
    recent: recent.map(toIdea),
    agents,
    strategies,
    score: {
      graded: all.graded,
      gate: { done: gate.trades, target: gate.needed },
      showStats,
      winRate: showStats ? all.winRate : null,
      avgR: showStats ? all.avgR : null,
      deskPct: gate.returnPct,
      spyPct: gate.spyReturnPct,
      curve: equityCurve(input.tickets, config, input.spy),
    },
    lesson: lessonOf(graded),
    monthCard: input.monthCard ?? null,
    moods: input.moods ? { today: input.moods.today, lines: [...input.moods.lines] } : null,
    scoreboard: input.scoreboard ?? null,
    journal: input.journal ?? null,
    watch: {
      moveBy: WATCH.moveBy,
      maxPerDay: WATCH.maxPerDay,
      max: WATCH.maxSymbols,
    },
    health: input.health
      ? { nextUpdateBy: input.health.nextUpdateBy, problems: [...input.health.problems] }
      : null,
    quant: input.quant
      ? (() => {
          const s = stats(input.graded.filter((g) => QUANT_RECIPE.test(g.proposal.recipeId)));
          return {
            version: input.quant.version,
            status: input.quant.status,
            trainedThrough: input.quant.trainedThrough,
            stats: input.quant.stats,
            desk: { graded: s.graded, avgR: s.avgR, winRate: s.winRate },
          };
        })()
      : null,
  };
}

/**
 * The paper account's return against holding SPY, from the first morning trade on: one point per day a
 * morning trade settled. Same trades and start as the money gate (exec/engine.ts gateScore).
 */
export function equityCurve(
  tickets: readonly TicketRow[],
  config: DeskConfig,
  spy: readonly Bar[] | null,
): [string, number, number | null][] {
  const settled = tickets
    .filter((r) => bucketOf(r.ticket.proposalId) === "core" && r.state === "settled" && r.result)
    .sort((a, b) => (a.result?.tradeDate ?? "").localeCompare(b.result?.tradeDate ?? ""));
  const firstAfter = settled[0]?.ticket.timeLimit.after;
  const closeOn = (date: string) => (spy ? [...spy].reverse().find((b) => b.date <= date) : undefined);
  const start = firstAfter ? closeOn(firstAfter) : undefined;
  const byDay = new Map<string, number>();
  for (const r of settled)
    if (r.result?.fill != null)
      byDay.set(r.result.tradeDate, (byDay.get(r.result.tradeDate) ?? 0) + r.result.pnl);
  // The gate compares through the last settled ticket, filled or not, so the curve ends there too.
  const lastDate = settled.at(-1)?.result?.tradeDate;
  if (lastDate && byDay.size && !byDay.has(lastDate)) byDay.set(lastDate, 0);
  const out: [string, number, number | null][] = [];
  let pnl = 0;
  for (const [date, dayPnl] of byDay) {
    pnl += dayPnl;
    const end = closeOn(date);
    const spyPct = start && end && start.close > 0 ? round2((end.close / start.close - 1) * 100) : null;
    out.push([date, round2((pnl / config.account.size) * 100), spyPct]);
  }
  return out;
}

/**
 * A short lesson from real graded trades: what the last 20 say about stops, targets and the setups
 * doing best and worst. None until there are enough trades to say anything.
 */
export function lessonOf(graded: readonly GradedRow[]): string | null {
  const last = graded.filter((g) => g.worst.fill !== null).slice(-20);
  if (last.length < MIN_GRADED_FOR_STATS) return null;
  const stops = last.filter((g) => g.worst.status === "stop").length;
  const targets = last.filter((g) => g.worst.status === "target1" || g.worst.status === "target2").length;
  const timeouts = last.filter((g) => g.worst.status === "close").length;
  const parts = [
    `Of the last ${last.length} graded trades, ${targets} reached a target, ${stops} were stopped out and ${timeouts} closed at the time stop.`,
  ];
  if (timeouts > targets + stops)
    parts.push("Most trades went nowhere by the cutoff: the moves were smaller than the targets assumed.");
  else if (stops > targets)
    parts.push(
      "Stops hit more often than targets: a small, fixed loss on each is what kept the account intact.",
    );
  else
    parts.push("Targets hit more often than stops: the plan is working, so the job is to keep following it.");
  return parts.join(" ");
}

const APP_DIR = join(DESK_ROOT, "app");

/** A short hash of the app's own files: it changes whenever any of them does. */
export function appBuildHash(dir = APP_DIR): string {
  const hash = createHash("sha256");
  for (const name of readdirSync(dir).sort()) hash.update(name).update(readFileSync(join(dir, name)));
  return hash.digest("hex").slice(0, 12);
}

/** Copies the app's files into `<site>/app/`, draws its PNG icons and writes its app.json. */
export function writeAppSite(site: string, feed: AppFeed): void {
  const out = join(site, "app");
  mkdirSync(out, { recursive: true });
  for (const name of readdirSync(APP_DIR)) copyFileSync(join(APP_DIR, name), join(out, name));
  // Phones keep the app's files until the service worker changes. A hash of the files in its cache
  // name makes it change with every new build, so phones pick up the new app.
  const sw = readFileSync(join(APP_DIR, "sw.js"), "utf8");
  writeFileSync(join(out, "sw.js"), sw.replace(/desk-app-v1/, `desk-app-${appBuildHash()}`));
  const require = createRequire(import.meta.url);
  const { Resvg } = require("@resvg/resvg-js") as typeof import("@resvg/resvg-js");
  const svg = readFileSync(join(APP_DIR, "icon.svg"), "utf8");
  for (const size of [192, 512])
    writeFileSync(
      join(out, `icon-${size}.png`),
      new Resvg(svg, { fitTo: { mode: "width", value: size } }).render().asPng(),
    );
  writeFileSync(join(out, "app.json"), `${JSON.stringify(feed)}\n`);
}
