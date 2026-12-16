import { isTradingDay, nextTradingDay } from "../core/calendar.ts";
import { completedBars, dayLabel, newYorkNow } from "../core/clock.ts";
import type { GradedRow, Ledger } from "../core/db.ts";
import type { Bar, DeskConfig, Proposal, Recipe } from "../core/types.ts";
import { estimatedEarnings, loadCatalysts } from "../data/catalysts.ts";
import { holdBlackout } from "../data/earnings.ts";
import { type DailyBarsProvider, DataError } from "../data/provider.ts";
import { runSetup } from "../engine/setups.ts";
import { moodBars, readMood } from "../risk/mood.ts";
import { regimeOn, swingRegimeVeto } from "../risk/regime.ts";
import { rule } from "../risk/riskDesk.ts";
import { panelLine } from "./panel.ts";
import { deskState } from "./state.ts";

/**
 * After-close swing alerts. The swing recipes (holds of 2, 3 and 5 sessions, and the 3-session short)
 * run on the day's finished bar after the close, and an approved idea goes to the phone that evening with
 * a bracket ticket to type in by hand. They keep their own record: logged as shadow ideas, so they never
 * count toward the day-trade account, its alert budget or the 50-trade gate, and graded over the whole
 * hold by the review. Nothing here can place an order; the ticket is text.
 */

export const SWING = {
  /** Swing trades open at once, alerted ones whose hold isn't over. */
  maxOpen: 3,
  /** Overnight gaps can jump the stop, so swing trades risk this share of the usual risk per trade. */
  riskFactor: 0.5,
  /** No swing position bigger than this share of the account. */
  maxPositionPct: 20,
  /** Graded paper trades a hold length needs before its alerts drop the UNPROVEN label. */
  provenAfter: 30,
} as const;

const ALERTED = "swing:alerted";

/** The sessions a hold covers: the entry session after `basedOn` and the ones after it. */
export function holdSessions(basedOn: string, holdDays: number): string[] {
  const out: string[] = [];
  let d = basedOn;
  for (let i = 0; i < holdDays; i++) {
    d = nextTradingDay(d);
    out.push(d);
  }
  return out;
}

/** Recipes that hold overnight, champions or challengers, never retired ones. */
export function swingRecipes(recipes: readonly Recipe[]): Recipe[] {
  return recipes.filter((r) => r.status !== "retired" && (r.genes.holdDays ?? 1) > 1);
}

/** Proposal ids sent as swing alerts, oldest first. */
export function swingAlerted(ledger: Ledger): string[] {
  try {
    const ids = JSON.parse(ledger.getState(ALERTED) ?? "[]");
    return Array.isArray(ids) ? ids.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

function markAlerted(ledger: Ledger, id: string): void {
  const ids = swingAlerted(ledger).filter((x) => x !== id);
  ids.push(id);
  ledger.setState(ALERTED, JSON.stringify(ids.slice(-1000)));
}

/**
 * Alerted swing trades still held after the close of `today`: their last session is still to come. A
 * trade whose entry didn't fill still counts until its hold ends, which errs on the careful side.
 */
export function openSwings(ledger: Ledger, recipes: readonly Recipe[], today: string): string[] {
  const hold = new Map(recipes.map((r) => [r.id, r.genes.holdDays ?? 1]));
  return swingAlerted(ledger).filter((id) => {
    const p = ledger.proposal(id);
    if (!p) return false;
    const last = holdSessions(p.basedOn, hold.get(p.recipeId) ?? 1).at(-1) ?? p.basedOn;
    return last > today;
  });
}

/** Alerted swing trades still held during `today`'s session, with their last session, for the morning list. */
export function swingsHeld(
  ledger: Ledger,
  recipes: readonly Recipe[],
  today: string,
): { proposal: Proposal; lastSession: string }[] {
  const hold = new Map(recipes.map((r) => [r.id, r.genes.holdDays ?? 1]));
  return swingAlerted(ledger).flatMap((id) => {
    const p = ledger.proposal(id);
    if (!p || p.basedOn >= today) return [];
    const last = holdSessions(p.basedOn, hold.get(p.recipeId) ?? 1).at(-1) ?? p.basedOn;
    return last >= today ? [{ proposal: p, lastSession: last }] : [];
  });
}

const sideWord = (side: "long" | "short") => (side === "long" ? "longs" : "shorts");
const keyOf = (holdDays: number, side: "long" | "short") => `${holdDays}:${side}`;

export interface SwingBucket {
  holdDays: number;
  side: "long" | "short";
  /** Every graded paper trade with this hold and side, alerted or shadow: the proof the label needs. */
  trades: number;
  avgR: number | null;
  /** The ones sent as swing alerts. */
  alerted: number;
  alertedAvgR: number | null;
}

const avg = (xs: readonly number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);

/** The swing record by hold length and side. */
export function swingRecord(
  recipes: readonly Recipe[],
  graded: readonly GradedRow[],
  alertedIds: readonly string[],
): SwingBucket[] {
  const hold = new Map(recipes.map((r) => [r.id, r.genes.holdDays ?? 1]));
  const alerted = new Set(alertedIds);
  const groups = new Map<
    string,
    { holdDays: number; side: "long" | "short"; all: number[]; sent: number[] }
  >();
  for (const r of swingRecipes(recipes)) {
    const holdDays = r.genes.holdDays ?? 1;
    const k = keyOf(holdDays, r.genes.side);
    if (!groups.has(k)) groups.set(k, { holdDays, side: r.genes.side, all: [], sent: [] });
  }
  for (const g of graded) {
    if (g.worst.fill === null) continue;
    const h = hold.get(g.proposal.recipeId);
    if (!h || h < 2) continue;
    const group = groups.get(keyOf(h, g.proposal.side));
    if (!group) continue;
    group.all.push(g.worst.r);
    if (alerted.has(g.proposal.id)) group.sent.push(g.worst.r);
  }
  return [...groups.values()]
    .sort((a, b) => a.holdDays - b.holdDays || a.side.localeCompare(b.side))
    .map((g) => ({
      holdDays: g.holdDays,
      side: g.side,
      trades: g.all.length,
      avgR: avg(g.all),
      alerted: g.sent.length,
      alertedAvgR: avg(g.sent),
    }));
}

const fmtR = (r: number | null) => (r === null ? "none yet" : `${r >= 0 ? "+" : ""}${r.toFixed(2)}R`);

/** The label on a swing alert: UNPROVEN until its hold length and side has enough graded trades. */
export function swingLabel(bucket: SwingBucket | undefined): string {
  const n = bucket?.trades ?? 0;
  if (n < SWING.provenAfter)
    return `SWING ALERT, UNPROVEN (paper only: ${n} of ${SWING.provenAfter} graded trades at this hold)`;
  return `SWING ALERT (paper record at this hold: ${n} trades, ${fmtR(bucket?.avgR ?? null)} a trade)`;
}

/** The swing record in one message, its own book apart from day trades. */
export function swingRecordText(rows: readonly SwingBucket[]): string {
  if (rows.length === 0) return "SWING RECORD: no swing recipes running.";
  return [
    "SWING RECORD (own book; never in the day-trade account or the 50-trade gate):",
    ...rows.map(
      (r) =>
        `- ${r.holdDays}-session ${sideWord(r.side)}: ${r.trades} graded, ${fmtR(r.avgR)} a trade; sent as alerts ${r.alerted}, ${fmtR(r.alertedAvgR)}${r.trades < SWING.provenAfter ? " (UNPROVEN)" : ""}`,
    ),
  ].join("\n");
}

const usd = (x: number) => `$${x.toFixed(2)}`;

/**
 * The bracket ticket to type into your own app. The entry is a stop-limit good for the next session
 * only. It says to cancel it after a gap past the far end, which the paper grade counts as expired (a
 * working stop-limit could still fill on a pullback that day). Stop and targets are good-till-cancelled
 * because the trade is held overnight; whatever is left is sold at the close of the last session.
 */
export function swingTicket(p: Proposal, shares: number, holdDays: number): string {
  const long = p.side === "long";
  const near = long ? p.entryLow : p.entryHigh;
  const far = long ? p.entryHigh : p.entryLow;
  const exit = long ? "Sell" : "Buy to cover";
  const sessions = holdSessions(p.basedOn, holdDays);
  const first = sessions[0] ?? p.basedOn;
  const last = sessions.at(-1) ?? first;
  if (shares < 1)
    return "ORDER TICKET: size is 0 shares at this account size and risk, so there is nothing to place.";
  const risk = Math.abs(far - p.stop);
  const r = (t: number) => (risk > 0 ? `${(Math.abs(t - far) / risk).toFixed(1)}R` : "");
  const half = Math.floor(shares / 2);
  const targets =
    half > 0
      ? `${exit} ${half} at ${usd(p.target1)} (${r(p.target1)}) and ${shares - half} at ${usd(p.target2)} (${r(p.target2)}), limit, GTC`
      : `${exit} ${shares} at ${usd(p.target2)} (${r(p.target2)}), limit, GTC`;
  return [
    "ORDER TICKET (copy it into your app yourself; the desk places nothing)",
    `Symbol: ${p.symbol}`,
    `Side: ${long ? "Buy" : "Sell short"}`,
    `Quantity: ${shares}`,
    `Entry: Stop limit, Day, ${dayLabel(first)} only. Stop ${usd(near)}, limit ${usd(far)}. Cancel it if it opens ${long ? "above" : "below"} ${usd(far)}, or if it is not filled that day.`,
    `Stop loss: ${exit} ${shares} at ${usd(p.stop)} (stop, GTC), placed once the entry fills.`,
    `Targets: ${targets}`,
    `Valid until: the close of ${dayLabel(last)} (session ${holdDays}). Whatever is left then, ${long ? "sell it" : "buy it back"} at the close and cancel the rest.`,
  ].join("\n");
}

export interface SwingAlert {
  proposal: Proposal;
  shares: number;
  holdDays: number;
  text: string;
}

export interface SwingResult {
  /** The session the alerts were drawn from (today), or null when the run was skipped. */
  session: string | null;
  alerts: SwingAlert[];
  skipped: { proposal: Proposal; reasons: string[] }[];
  /** Why nothing ran, or what was left out. */
  notes: string[];
}

/** The after-close swing scan. Run it after the day's grading; it logs every idea it finds. */
export async function swingScan(opts: {
  ledger: Ledger;
  config: DeskConfig;
  recipes: readonly Recipe[];
  provider: DailyBarsProvider;
  now?: Date;
}): Promise<SwingResult> {
  const { ledger, config } = opts;
  const now = opts.now ?? new Date();
  const today = newYorkNow(now).date;
  const result: SwingResult = { session: null, alerts: [], skipped: [], notes: [] };
  const recipes = swingRecipes(opts.recipes);
  if (recipes.length === 0) {
    result.notes.push("no swing recipes running");
    return result;
  }
  if (!isTradingDay(today)) {
    result.notes.push("the market was shut today");
    return result;
  }

  const bars = new Map<string, Bar[]>();
  for (const symbol of config.watchlist) {
    try {
      const series = completedBars(await opts.provider.dailyBars(symbol), now);
      if (series.at(-1)?.date === today) bars.set(symbol, series);
    } catch (error) {
      if (!(error instanceof DataError)) throw error;
    }
  }
  if (bars.size === 0) {
    result.notes.push(`no finished bar for ${today} yet (runs after 4:15 PM New York)`);
    return result;
  }
  result.session = today;

  const state = deskState(ledger, config, today, now);
  let regime = null;
  if (config.regime) {
    const { symbol, days } = config.regime;
    try {
      const spy = bars.get(symbol) ?? completedBars(await opts.provider.dailyBars(symbol), now);
      regime = regimeOn(symbol, spy, days, today);
      // Every idea this run records is tagged with the mood of its signal day (risk/mood.ts).
      readMood(ledger, await moodBars(opts.provider, symbol, today, days, now, spy), days, today, symbol);
    } catch (error) {
      if (!(error instanceof DataError)) throw error;
    }
    if (!regime) result.notes.push(`${symbol}: market mood not checked`);
  }

  const ideas = recipes
    .flatMap((recipe) =>
      [...bars].map(([symbol, series]) => {
        const idea = runSetup(symbol, series, recipe);
        return idea ? { idea, recipe } : null;
      }),
    )
    .filter((x): x is { idea: NonNullable<ReturnType<typeof runSetup>>; recipe: Recipe } => x !== null)
    .sort((a, b) => b.idea.score - a.idea.score || a.idea.symbol.localeCompare(b.idea.symbol));
  if (ideas.length === 0) return result;

  const open = openSwings(ledger, opts.recipes, today);
  const openSymbols = new Set(open.map((id) => ledger.proposal(id)?.symbol));
  const risk = {
    ...config.risk,
    riskPerTradePct: config.risk.riskPerTradePct * SWING.riskFactor,
    maxPositionPct: Math.min(config.risk.maxPositionPct, SWING.maxPositionPct),
  };
  const swingConfig = { ...config, risk };
  const record = swingRecord(opts.recipes, ledger.graded(), swingAlerted(ledger));
  const runId = ledger.startRun("swing", `after the close of ${today}`);
  const sentToday = new Set<string>();

  for (const { idea, recipe } of ideas) {
    if (ledger.hasProposal(idea.recipeId, idea.symbol, idea.basedOn)) continue;
    const holdDays = recipe.genes.holdDays ?? 2;
    const proposal: Proposal = { ...idea, id: `${idea.basedOn}:${idea.symbol}:${idea.recipeId}`, runId };
    const sessions = holdSessions(today, holdDays);
    // The day-trade limits that matter overnight still rule: kill switch, halt, daily and weekly stops,
    // cooling off. The day-trade alert budget and today's day-trade symbols don't.
    const ruling = rule(
      proposal,
      {
        ...state,
        ...(regime ? { trend: regime.trend } : {}),
        alertsToday: 0,
        symbolsToday: new Set(),
        // Its own paper record with its own limit (SWING.maxOpen), apart from the stock account's cash.
        openTrades: 0,
        capitalInUse: 0,
        earnings: earningsInHold(ledger, today, sessions, now),
      },
      swingConfig,
    );
    const reasons = [...ruling.vetoes];
    const mood = regime ? swingRegimeVeto(proposal.side, regime) : null;
    if (mood) reasons.push(mood);
    if (openSymbols.has(proposal.symbol) || sentToday.has(proposal.symbol))
      reasons.push(`${proposal.symbol} already has a swing trade on`);
    if (open.length + result.alerts.length >= SWING.maxOpen)
      reasons.push(`${SWING.maxOpen} swing trades are already open`);

    ledger.addProposal(proposal, ruling.shares, "shadow");
    if (reasons.length) {
      ledger.addVerdict({
        proposalId: proposal.id,
        by: "risk-desk",
        kind: "comment",
        reason: `swing alert held back: ${reasons.join("; ")}`,
      });
      result.skipped.push({ proposal, reasons });
      continue;
    }
    ledger.addVerdict({
      proposalId: proposal.id,
      by: "desk",
      kind: "comment",
      reason: "sent as an after-close swing alert: its own paper record, never in the day-trade account",
    });
    markAlerted(ledger, proposal.id);
    // The bars and recipe it was drawn from, so `desk replay` can show it again.
    const series = bars.get(proposal.symbol);
    if (series) ledger.saveSnapshot(proposal.id, recipe, series);
    sentToday.add(proposal.symbol);
    const bucket = record.find((b) => b.holdDays === holdDays && b.side === proposal.side);
    const far = proposal.side === "long" ? proposal.entryHigh : proposal.entryLow;
    const atStop = Math.round(ruling.shares * Math.abs(far - proposal.stop) * 100) / 100;
    const text = [
      swingLabel(bucket),
      `${proposal.symbol} ${proposal.side.toUpperCase()}, ${holdDays}-session hold (${recipe.name}). ${proposal.why}`,
      swingTicket(proposal, ruling.shares, holdDays),
      `OVERNIGHT RISK: sized at half the usual risk, about ${usd(atStop)} at the stop. A gap can open past the stop; the paper grade then exits at the open, so a loss can be bigger than 1R. Open swing trades: ${open.length + result.alerts.length + 1} of ${SWING.maxOpen}.`,
    ].join("\n");
    result.alerts.push({ proposal, shares: ruling.shares, holdDays, text });
  }
  // The strategy panel's count, once every swing recipe has logged its view of today's bars.
  const all = ledger.proposals();
  for (const a of result.alerts) {
    const row = ledger.proposal(a.proposal.id);
    if (row) a.text = `${a.text}\n${panelLine(all, row)}`;
  }
  ledger.finishRun(runId, `${result.alerts.length} swing alerts, ${result.skipped.length} held back`);
  return result;
}

/** Earnings inside the hold: the calendar first, then SEC-estimated dates for what it doesn't cover. */
function earningsInHold(
  ledger: Ledger,
  today: string,
  sessions: readonly string[],
  now: Date,
): Map<string, string> {
  const known = holdBlackout(ledger, today, sessions, now);
  const last = sessions.at(-1) ?? today;
  for (const [symbol, why] of estimatedEarnings(loadCatalysts(today), today, last, known))
    known.set(symbol, why);
  return known;
}
