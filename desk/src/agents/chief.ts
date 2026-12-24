import { isTradingDay, zonedInstant } from "../core/calendar.ts";
import { newYorkNow } from "../core/clock.ts";
import type { GradedRow, Ledger, TicketRow } from "../core/db.ts";
import type { Bar, DeskConfig, Recipe } from "../core/types.ts";
import { earningsStatus } from "../data/earnings.ts";
import { gateScore } from "../exec/engine.ts";
import { probations } from "../flow/probation.ts";
import { benchReason, isBenched } from "../flow/selfReview.ts";
import { summarize } from "../lab/stats.ts";
import { AI_ERROR_KEY, type AiDesk, monthSpend, SEAT_NAMES } from "./seats.ts";

/**
 * The Chief, the desk's overseer (the team plan's layer 1). Plain code: after each run it checks that the
 * scheduled runs fired, keeps the record, and writes one health report into the public feed (desk.json),
 * where Claude Duet or any other reader can see it. A missed run is also sent to your phone, once.
 *
 * It can only speak when something runs. If GitHub stops running the desk entirely, the Chief is silent
 * too; that is what `nextUpdateBy` is for: a reader who finds the feed older than that knows the desk
 * itself has stopped.
 */

const NY = "America/New_York";

/** Each scheduled job, by New York time: when its window opens, and when it counts as missed. */
const EXPECTED = [
  { kind: "scan", label: "morning scan", from: "07:00", by: "09:00" },
  { kind: "review", label: "after-close review", from: "16:00", by: "18:30" },
] as const;
/** During the session the 15-minute scan should never go quiet for longer than this. */
const INTRADAY_GAP_MINUTES = 45;
const INTRADAY_WINDOW = { from: "10:15", to: "15:15" } as const;

export interface RunHealth {
  kind: string;
  label: string;
  last: string | null;
  note: string;
  /** Why it counts as missed, or null. */
  missed: string | null;
}

export interface Health {
  checkedAt: string;
  ok: boolean;
  /** Plain sentences, worst first. Empty when all is well. */
  problems: string[];
  runs: RunHealth[];
  gate: { done: number; target: number };
  graded: { total: number; lastTradeDate: string | null } & ResultStats;
  benched: string[];
  /** Each benched champion's forward record, with why it was benched. */
  benchedStats: ({ name: string; why: string } & ResultStats)[];
  probation: string[];
  killSwitch: boolean;
  halted: boolean;
  earnings: string;
  ai: { key: boolean; seats: number; spentThisMonthUsd: number; budgetUsd: number };
  /** If the feed is older than this, the desk itself has stopped running. */
  nextUpdateBy: string;
}

/**
 * Win rate and average result of graded ideas, on the worst-case grade. Only filled ideas count: a win is
 * a result above 0R. Both are null with no filled idea, so a reader never mistakes "none yet" for 0%.
 */
export interface ResultStats {
  ideas: number;
  filled: number;
  wins: number;
  winRatePct: number | null;
  avgR: number | null;
}

export function resultStats(graded: readonly GradedRow[]): ResultStats {
  const s = summarize(graded.map((g) => g.worst));
  return {
    ideas: s.ideas,
    filled: s.filled,
    wins: s.wins,
    winRatePct: s.winRate === null ? null : Math.round(s.winRate * 1000) / 10,
    avgR: s.avgR === null ? null : Math.round(s.avgR * 100) / 100,
  };
}

function shiftDate(date: string, days: number): string {
  const d = new Date(`${date}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** The latest trading day, on or before `now`, whose `hhmm` (New York) has passed. */
function latestDayPast(now: Date, hhmm: string): string | null {
  let date = newYorkNow(now).date;
  for (let i = 0; i < 10; i++) {
    if (isTradingDay(date) && zonedInstant(date, hhmm, NY) <= now) return date;
    date = shiftDate(date, -1);
  }
  return null;
}

const nice = (date: string) =>
  new Date(`${date}T12:00:00Z`).toLocaleDateString("en-US", {
    weekday: "short",
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  });

/**
 * Which scheduled runs should have happened by now and didn't. A run due before the ledger's first run
 * is never counted missed: the desk wasn't there yet.
 */
export function runHealth(ledger: Ledger, now = new Date()): RunHealth[] {
  const last = new Map(ledger.lastRuns().map((r) => [r.kind, r]));
  const born = ledger.firstRunAt();
  const out: RunHealth[] = [];
  for (const e of EXPECTED) {
    const run = last.get(e.kind);
    const day = latestDayPast(now, e.by);
    let missed: string | null = null;
    if (day && born) {
      const due = zonedInstant(day, e.from, NY).toISOString();
      if (born < due && (!run || run.startedAt < due)) missed = `the ${e.label} for ${nice(day)} didn't run`;
    }
    out.push({ kind: e.kind, label: e.label, last: run?.startedAt ?? null, note: run?.note ?? "", missed });
  }
  const run = last.get("intraday");
  out.push({
    kind: "intraday",
    label: "15-minute scan",
    last: run?.startedAt ?? null,
    note: run?.note ?? "",
    missed: quietScan(ledger, now, born),
  });
  return out;
}

/**
 * Whether the 15-minute scan went quiet today, or null. The Chief mostly speaks right after a scan, when
 * the latest one is always seconds old, so it looks at the wait before that scan as well as the time since.
 */
function quietScan(ledger: Ledger, now: Date, born: string | null): string | null {
  const today = newYorkNow(now).date;
  const start = zonedInstant(today, INTRADAY_WINDOW.from, NY);
  const end = zonedInstant(today, INTRADAY_WINDOW.to, NY);
  if (!isTradingDay(today) || now < start || now > end || !born || born >= start.toISOString()) return null;
  // The first scan is due as the window opens, so the count starts one normal gap before it.
  const open = start.getTime() - INTRADAY_GAP_MINUTES * 60_000;
  const times = ledger
    .scansSince("intraday", new Date(open).toISOString())
    .map((t) => new Date(t).getTime())
    .filter((t) => t <= now.getTime());
  const [latest = open, before = open] = times;
  const minutes = (ms: number) => Math.round(ms / 60_000);
  const clock = (ms: number) =>
    new Date(ms).toLocaleTimeString("en-US", {
      timeZone: "America/Denver",
      hour: "numeric",
      minute: "2-digit",
    });
  if (minutes(now.getTime() - latest) > INTRADAY_GAP_MINUTES)
    return `the 15-minute scan has been quiet for over ${INTRADAY_GAP_MINUTES} minutes`;
  if (times.length > 0 && minutes(latest - before) > INTRADAY_GAP_MINUTES)
    return times.length > 1
      ? `the 15-minute scan was quiet for ${minutes(latest - before)} minutes, from ${clock(before)} to ${clock(latest)} MT`
      : `the first 15-minute scan of the day only came at ${clock(latest)} MT`;
  return null;
}

/** When the desk should next have run: the coming trading day's morning scan, plus its slack. */
function nextUpdateBy(now: Date): string {
  let date = newYorkNow(now).date;
  for (let i = 0; i < 10; i++) {
    const by = zonedInstant(date, "09:00", NY);
    if (isTradingDay(date) && by > now) return by.toISOString();
    date = shiftDate(date, 1);
  }
  return new Date(now.getTime() + 4 * 86_400_000).toISOString();
}

/**
 * Records a scan that got no prices at all (or clears it once prices are back), so the Chief and the
 * app's banner say so instead of "all clear".
 */
export function noteDataOutage(ledger: Ledger, scan: string, errors: readonly string[] | null): void {
  const key = `data_outage:${scan}`;
  if (!errors) {
    if (ledger.getState(key)) ledger.setState(key, "");
    return;
  }
  const first = errors[0]?.replace(/^[^:]+: /, "") ?? "no reason given";
  ledger.setState(key, `the ${scan} got no market data (${first})`);
}

const OUTAGE_SCANS = ["morning scan", "intraday scan", "crypto scan", "futures and commodities scan"];

/** Scans whose last run got no market data at all (cli.ts noteDataOutage). */
export function dataOutages(ledger: Ledger): string[] {
  return OUTAGE_SCANS.flatMap((s) => {
    const note = ledger.getState(`data_outage:${s}`);
    return note ? [note] : [];
  });
}

export function chiefHealth(opts: {
  ledger: Ledger;
  config: DeskConfig;
  recipes: readonly Recipe[];
  tickets: readonly TicketRow[];
  spy: readonly Bar[] | null;
  ai: AiDesk;
  now?: Date;
}): Health {
  const { ledger, config, recipes, ai } = opts;
  const now = opts.now ?? new Date();
  const runs = runHealth(ledger, now);
  const gate = gateScore(opts.tickets, config, opts.spy);
  const graded = ledger.graded({});
  const benchedRecipes = recipes.filter((r) => r.status === "champion" && isBenched(ledger, r.id));
  const benched = benchedRecipes.map((r) => r.name);
  const benchedStats = benchedRecipes.map((r) => ({
    name: r.name,
    why: benchReason(ledger, r.id),
    ...resultStats(graded.filter((g) => g.proposal.recipeId === r.id)),
  }));
  const onProbation = Object.keys(probations(ledger)).map(
    (id) => recipes.find((r) => r.id === id)?.name ?? id,
  );
  const killSwitch = ledger.getState("kill_switch") === "on";
  const halted = ledger.getState("halted") === "on";
  const spend = monthSpend(ledger, now);
  const problems = [
    ...(killSwitch ? ["the kill switch is on: no alerts until you resume"] : []),
    ...(halted ? [`the paper account is halted after a ${config.risk.drawdownHaltPct}% drawdown`] : []),
    ...runs.flatMap((r) => (r.missed ? [r.missed] : [])),
    ...dataOutages(ledger),
    ...(benched.length ? [`benched: ${benched.join(", ")}`] : []),
    ...aiFailure(ledger, now),
    ...(ai.hasKey && ai.overMonthlyBudget()
      ? [`the AI seats reached this month's $${ai.settings.monthlyBudgetUsd} budget and are quiet`]
      : ai.hasKey && ai.overDailyBudget()
        ? [`the AI seats reached today's $${ai.dailyBudgetUsd} AI limit and are quiet until tomorrow (UTC)`]
        : []),
  ];
  return {
    checkedAt: now.toISOString(),
    ok: problems.length === 0,
    problems,
    runs,
    gate: { done: gate.trades, target: gate.needed },
    graded: {
      total: graded.length,
      lastTradeDate: graded.at(-1)?.worst.tradeDate ?? null,
      ...resultStats(graded),
    },
    benched,
    benchedStats,
    probation: onProbation,
    killSwitch,
    halted,
    earnings: earningsStatus(ledger, now).note,
    ai: {
      key: ai.hasKey,
      seats: SEAT_NAMES.filter((s) => ai.seatOn(s)).length,
      spentThisMonthUsd: Math.round(spend.total * 100) / 100,
      budgetUsd: ai.settings.monthlyBudgetUsd,
    },
    nextUpdateBy: nextUpdateBy(now),
  };
}

/** One line for the phone or the log. */
export function healthLine(h: Health): string {
  const head = h.ok
    ? "HELM (CAPTAIN): all clear."
    : `HELM (CAPTAIN): ${h.problems.length} to look at: ${h.problems.join("; ")}.`;
  return `${head} Gate: ${h.gate.done} of ${h.gate.target} paper trades; ${h.graded.total} ideas graded.`;
}

const WARNED_KEY = "chief:warned";

/** The problems not sent yet: each goes to the phone once while it lasts, and again if it comes back. */
function newWarnings(ledger: Ledger, h: Health): string[] {
  let sent: string[] = [];
  try {
    sent = JSON.parse(ledger.getState(WARNED_KEY) ?? "[]") as string[];
  } catch {
    sent = [];
  }
  return h.problems.filter((p) => !sent.includes(p)).map((p) => `HELM (CAPTAIN): ${p}.`);
}

/**
 * Sends the Chief's new warnings, and the month's AI spend warning, in one message. Each counts as sent
 * only once the message went out: with no phone set up, or when the send fails (the error is thrown),
 * they wait for the next run. Returns the lines sent.
 */
export async function sendWarnings(
  ledger: Ledger,
  h: Health,
  ai: Pick<AiDesk, "hasKey" | "spendWarning" | "spendWarned"> | null,
  send: ((text: string) => Promise<unknown>) | null,
): Promise<string[]> {
  const spend = ai?.hasKey ? ai.spendWarning() : null;
  const lines = [...newWarnings(ledger, h), ...(spend ? [spend.text] : [])];
  if (lines.length > 0) {
    if (!send) return [];
    await send(lines.join("\n"));
    if (spend) ai?.spendWarned(spend.at);
  }
  // Remember what is current: a problem that clears and comes back is sent again.
  ledger.setState(WARNED_KEY, JSON.stringify(h.problems));
  return lines;
}

/** A failed AI call in the last day: the AI goes quiet on a bad key or model, so say it out loud. */
export function aiFailure(ledger: Ledger, now: Date): string[] {
  const raw = ledger.getState(AI_ERROR_KEY);
  if (!raw) return [];
  try {
    const e = JSON.parse(raw) as { at: string; seat: string; what: string };
    if (now.getTime() - Date.parse(e.at) > 86_400_000) return [];
    return [
      `an AI call failed (${e.seat}: ${e.what}) at ${e.at.slice(0, 16).replace("T", " ")} UTC; if it repeats, check the API key and model name`,
    ];
  } catch {
    return [];
  }
}
