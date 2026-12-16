import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { DESK_ROOT } from "../core/config.ts";
import type { Bar, DeskConfig, Proposal, Side } from "../core/types.ts";
import { sma } from "../engine/indicators.ts";

/**
 * Quinn, the quant desk. Plain code, no AI: desk/quant (Python) fits a ridge formula on years of daily
 * bars, re-tests itself every week on data it never saw (README there), and each weekday evening writes
 * the next session's top picks to a JSON file. The morning scan reads that file. By default every pick is
 * recorded and graded in shadow, never alerted and never ticketed. With `quant.alerts` true a pick goes
 * through the Risk Desk and the same alert path as Rico's ideas, but only while the formula's status is
 * proven: never while it is unproven (the research formula, never through the gates) or benched.
 */
export const QUINN = { name: "quinn", label: "Quinn, the quant desk" } as const;

/** A quant pick's recipe id: `quant@v<version>`, one per formula version. */
export const quantRecipeId = (version: number) => `quant@v${version}`;
export const QUANT_RECIPE = /^quant@v\d+$/;

/**
 * Sessions a quant pick is graded over by the desk (flow/review.ts holdsOf). The desk's grader holds a
 * plan for a fixed number of sessions; the quant's exits run longer (fixed10: 10 sessions, chand and
 * half_be: up to 60, donch: up to 120). Ten sessions is the longest hold the desk's recipes allow and the
 * one exit (fixed10) it reproduces exactly; the others are cut off there. See QUANT_PLANS.
 */
export const QUANT_HOLD_DAYS = 10;

/**
 * Statuses whose picks may be alerted when `quant.alerts` is true. The quant desk calls a champion that
 * passed every gate and its shadow trial "proven"; "champion" is accepted as the same thing. Never
 * "unproven" (the research formula, never through the gates) or "benched" (failed its drift check).
 */
export const QUANT_ALERT_STATUSES: ReadonlySet<string> = new Set(["proven", "champion"]);

export interface QuantPick {
  symbol: string;
  side: Side;
  predicted_r: number;
  band?: string | null;
  band_avg_r?: number | null;
  band_win?: number | null;
  close: number;
  atr20: number;
  stop: number | null;
  exit: { name: string; rule: string };
  tier?: string;
  top_reasons?: { feature: string; contribution: number }[];
}

/** The quant desk's honest numbers, as `python -m quant score` writes them (no tickers). */
export interface QuantStats {
  walkForward?: {
    trades: number;
    avgR: number | null;
    winRate: number | null;
    vsRandomR: number | null;
  } | null;
  holdout?: { trades: number; avgR: number | null; from?: string | null; to?: string | null } | null;
  badYearR?: number | null;
  yearsUp?: number | null;
  randomAsGood?: number | null;
  live?: { trades: number; avgR: number | null } | null;
}

export interface QuantPicksFile {
  version: number;
  status: string;
  trained_through: string;
  /** The last finished session the picks were drawn from; they are for the session after it. */
  session: string;
  generated?: string;
  picks: QuantPick[];
  warning?: string;
  stats?: QuantStats | null;
}

export type QuantRead = { file: QuantPicksFile; note: null } | { file: null; note: string };

/** Where the picks file is, and the weekly report beside it (report.md in the same folder). */
export function quantPaths(config: Pick<DeskConfig, "quant">): { picks: string; report: string } | null {
  const q = config.quant;
  if (!q) return null;
  const picks = isAbsolute(q.picksPath) ? q.picksPath : join(DESK_ROOT, q.picksPath);
  return { picks, report: join(dirname(picks), "report.md") };
}

const isNum = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x);

function validPick(p: unknown): p is QuantPick {
  const x = p as QuantPick;
  return (
    typeof x === "object" &&
    x !== null &&
    typeof x.symbol === "string" &&
    /^[A-Z][A-Z0-9.-]{0,9}$/.test(x.symbol) &&
    (x.side === "long" || x.side === "short") &&
    isNum(x.predicted_r) &&
    isNum(x.close) &&
    x.close > 0 &&
    isNum(x.atr20) &&
    x.atr20 > 0 &&
    typeof x.exit?.name === "string"
  );
}

/**
 * Reads the picks file. Never throws: a missing, unreadable or malformed file is a note for the run log,
 * and the desk carries on without the quant picks.
 */
export function readQuantPicks(path: string): QuantRead {
  if (!existsSync(path)) return { file: null, note: `no quant picks file at ${path}` };
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    return { file: null, note: `the quant picks file could not be read (${(error as Error).message})` };
  }
  const f = raw as QuantPicksFile;
  if (
    typeof f !== "object" ||
    f === null ||
    !Number.isInteger(f.version) ||
    typeof f.status !== "string" ||
    typeof f.session !== "string" ||
    !/^\d{4}-\d{2}-\d{2}$/.test(f.session) ||
    !Array.isArray(f.picks)
  )
    return {
      file: null,
      note: "the quant picks file is not in the expected shape (version, status, session, picks)",
    };
  return { file: { ...f, picks: f.picks.filter(validPick) }, note: null };
}

/** How the desk grades a quant exit: the closest rule its grader has, and what differs. */
export interface QuantPlan {
  exit?: "trail";
  breakEvenR?: number;
  /** Targets in R from the entry. With a trailing exit they are nominal: the grader ignores them. */
  target1R: number;
  target2R: number;
  /** What the desk's grade does differently from the quant's own simulator, in words. */
  mismatch: string;
}

export const QUANT_PLANS: Readonly<Record<string, QuantPlan>> = {
  fixed10: {
    target1R: 3,
    target2R: 3,
    mismatch: "none in the rule (all out at +3R, else at the close of session 10); costs are the desk's",
  },
  chand: {
    exit: "trail",
    target1R: 2,
    target2R: 3,
    mismatch: `the desk trails 2 ATR (the planned risk) under the best close, not 3, and stops at ${QUANT_HOLD_DAYS} sessions, not 60`,
  },
  half_be: {
    exit: "trail",
    breakEvenR: 1,
    target1R: 2,
    target2R: 3,
    mismatch: `no half off at +1R: the stop moves to the entry after a +1R session and trails 2 ATR, for ${QUANT_HOLD_DAYS} sessions, not 60`,
  },
  donch: {
    exit: "trail",
    target1R: 2,
    target2R: 3,
    mismatch: `the desk trails 2 ATR under the best close for ${QUANT_HOLD_DAYS} sessions; the quant waits for a close under the prior 20-day low, up to 120 sessions`,
  },
};

export function quantPlan(exitName: string): QuantPlan {
  return (
    QUANT_PLANS[exitName] ?? {
      exit: "trail",
      target1R: 2,
      target2R: 3,
      mismatch: `the desk has no rule for the "${exitName}" exit: graded as a 2-ATR trail for ${QUANT_HOLD_DAYS} sessions`,
    }
  );
}

const round2 = (x: number) => Math.round(x * 100) / 100;
const signed = (x: number) => `${x >= 0 ? "+" : ""}${x.toFixed(2)}`;

/**
 * A pick as a desk proposal for the session after `file.session`. Entry at the open (anchor "open": the
 * levels are drawn from the close and move with the open, as the quant enters at the next open), the
 * quant's stop (k ATR20 below the close), and the closest grading rule the desk has (QUANT_PLANS).
 * `bars`: the desk's own daily bars for the symbol, for the average volume the Risk Desk checks.
 */
export function quantProposal(
  file: QuantPicksFile,
  pick: QuantPick,
  runId: string,
  bars: readonly Bar[] | null,
): Proposal {
  const recipeId = quantRecipeId(file.version);
  const dir = pick.side === "long" ? 1 : -1;
  const entry = round2(pick.close);
  const stop = round2(isNum(pick.stop) && pick.stop > 0 ? pick.stop : pick.close - dir * 2 * pick.atr20);
  const risk = Math.abs(entry - stop);
  const plan = quantPlan(pick.exit.name);
  const avgVolume = bars ? sma(bars.map((b) => b.volume).slice(-20), 20) : null;
  const reasons = (pick.top_reasons ?? [])
    .slice(0, 3)
    .map((r) => `${r.feature} ${signed(r.contribution)}`)
    .join(", ");
  const band =
    pick.band && isNum(pick.band_avg_r)
      ? `, the day's ${pick.band} by score (${signed(pick.band_avg_r)}R a trade${isNum(pick.band_win) ? `, ${Math.round(pick.band_win * 100)}% winners` : ""} on unseen years)`
      : "";
  const why = [
    `Quinn (quant v${file.version}, ${file.status}): predicted ${signed(pick.predicted_r)}R${band}`,
    `exit ${pick.exit.name}: ${pick.exit.rule}`,
    `graded here over ${QUANT_HOLD_DAYS} sessions${plan.exit === "trail" ? " with a trailing stop (targets are nominal)" : ""}; differs: ${plan.mismatch}`,
    ...(reasons ? [`top reasons: ${reasons}`] : []),
  ].join("; ");
  return {
    id: `${file.session}:${pick.symbol}:${recipeId}`,
    runId,
    recipeId,
    agent: QUINN.name,
    symbol: pick.symbol,
    side: pick.side,
    basedOn: file.session,
    entryLow: entry,
    entryHigh: entry,
    stop,
    target1: round2(entry + dir * plan.target1R * risk),
    target2: round2(entry + dir * plan.target2R * risk),
    atr: round2(pick.atr20),
    lastClose: pick.close,
    avgVolume: avgVolume === null ? 0 : Math.round(avgVolume),
    score: Math.round(pick.predicted_r * 100) / 100,
    why,
    anchor: "open",
    ...(plan.exit ? { exit: plan.exit } : {}),
    ...(plan.breakEvenR ? { breakEvenR: plan.breakEvenR } : {}),
  };
}

/** The ledger key holding the quant champion's latest numbers, for the app feed. */
export const QUANT_SUMMARY_KEY = "quant:summary";

/** What the app feed shows about the quant desk: its status and honest numbers, no tickers. */
export interface QuantSummary {
  version: number;
  status: string;
  session: string;
  trainedThrough: string;
  stats: QuantStats | null;
}

export function quantSummary(file: QuantPicksFile): QuantSummary {
  return {
    version: file.version,
    status: file.status,
    session: file.session,
    trainedThrough: file.trained_through,
    stats: file.stats ?? null,
  };
}

/**
 * The sections of report.md sent to the phone, by heading: everything that changed this week (however
 * many bullets) and the champion's honest numbers (walk-forward, holdout, Monte Carlo, random picks, live
 * record). Selected by heading, not cut by a line count, so the out-of-sample numbers are never dropped in
 * the weeks the formula changes. Tables and the challenger list stay in the report.
 */
export const QUANT_WEEKLY_SECTIONS: readonly string[] = ["What changed", "The champion"];

/** The weekly improve run's slot (quant.yml "41 6 * * 6"): Saturday 06:41 UTC. */
export const QUANT_IMPROVE_SLOT = { day: 6, hour: 6, minute: 41 } as const;

/** The date (YYYY-MM-DD, UTC) of the latest weekly improve slot at or before `now`. */
export function lastImproveSlot(now: Date): string {
  const { day, hour, minute } = QUANT_IMPROVE_SLOT;
  const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), hour, minute));
  let back = (d.getUTCDay() - day + 7) % 7;
  if (back === 0 && d.getTime() > now.getTime()) back = 7;
  d.setUTCDate(d.getUTCDate() - back);
  return d.toISOString().slice(0, 10);
}

/**
 * The quant desk's weekly report (report.md) for the weekly message, as plain text: its title and run
 * line, then the QUANT_WEEKLY_SECTIONS (headings and bold marks dropped, blank lines and tables skipped).
 * The message splitter handles the length. Null when the quant desk is off; a line when the report is
 * missing. A report whose run date is before the latest Saturday improve slot says so: this week's run
 * has not replaced it, so it failed or is late (a 7-day-old report is last week's, not this week's).
 */
export function quantWeekly(config: Pick<DeskConfig, "quant">, now = new Date()): string | null {
  const paths = quantPaths(config);
  if (!config.quant?.enabled || !paths) return null;
  if (!existsSync(paths.report)) return "QUANT DESK (Quinn): no weekly report found this week.";
  const raw = readFileSync(paths.report, "utf8");
  const plain = (l: string) =>
    l
      .replace(/^#+\s*/, "")
      .replace(/\*\*/g, "")
      .replace(/`/g, "")
      .trimEnd();
  const lines: string[] = [];
  let section: string | null = null;
  for (const l of raw.split("\n")) {
    if (/^##\s/.test(l)) section = plain(l);
    const keep = section === null || QUANT_WEEKLY_SECTIONS.some((s) => section?.startsWith(s) ?? false);
    if (!keep || !l.trim() || l.startsWith("|") || /^What a score/.test(l.trim())) continue;
    lines.push(plain(l));
  }
  const runDate =
    /^Run (\d{4}-\d{2}-\d{2})\b/m.exec(raw)?.[1] ?? statSync(paths.report).mtime.toISOString().slice(0, 10);
  const slot = lastImproveSlot(now);
  const ageDays = Math.floor((now.getTime() - Date.parse(`${runDate}T00:00:00Z`)) / 86_400_000);
  const stale =
    runDate < slot
      ? [
          `(This report is from ${runDate}, ${ageDays} days ago: this week's improve run (Saturday ${slot}) has not replaced it, so it failed or is late.)`,
        ]
      : [];
  return ["QUANT DESK (Quinn), from its weekly report:", ...lines, ...stale].join("\n");
}
