import { QUANT_HOLD_DAYS, QUANT_RECIPE } from "../agents/quinn.ts";
import { spottedIntraday } from "../core/buckets.ts";
import { outByFor, zonedInstant } from "../core/calendar.ts";
import { completedBars } from "../core/clock.ts";
import type { Ledger, ProposalRow } from "../core/db.ts";
import type { Bar, DeskConfig, Outcome } from "../core/types.ts";
import type { MinuteBarsProvider } from "../data/alpaca.ts";
import { type DailyBarsProvider, DataError } from "../data/provider.ts";
import { type Costs, gradeHold } from "../engine/grade.ts";
import { gradeMinutes } from "../engine/gradeMinutes.ts";
import { deskState } from "./state.ts";

/** Each recipe's hold in sessions (Genes.holdDays), for grading; unknown recipes are day trades. */
export function holdsOf(
  recipes: readonly { id: string; genes: { holdDays?: number } }[],
): (id: string) => number {
  const map = new Map(recipes.map((r) => [r.id, r.genes.holdDays ?? 1]));
  // A council pick carries its hold in its id: "council-h3" holds three sessions (lab/council.ts). A quant
  // pick ("quant@v1") is graded over QUANT_HOLD_DAYS sessions (agents/quinn.ts).
  return (id) =>
    map.get(id) ?? (QUANT_RECIPE.test(id) ? QUANT_HOLD_DAYS : Number(/^council-h(\d+)$/.exec(id)?.[1] ?? 1));
}

/** A daily close can differ this much between two readings of the same day without any adjustment. */
const SAME_PRICE = 0.0015;
/** A move this big in an old close is a split, not a dividend. */
const SPLIT_LIKE = 0.2;

/**
 * How the price history was rescaled since a plan was drawn: today's close for the plan's own day over the
 * close it was drawn from. Every dividend or split rewrites the older prices, while the plan keeps the
 * levels it was saved with, so a trade held through one was graded against prices on another scale.
 *
 * 1 when nothing changed. A one-session trade follows only a split: a dividend on its own day moves the
 * open for real, and an order placed the evening before isn't moved with it.
 */
export function rescaled(
  p: Pick<ProposalRow, "symbol" | "basedOn" | "lastClose">,
  bars: readonly Bar[],
  hold: number,
): number {
  if (p.symbol.includes("/") || !(p.lastClose > 0)) return 1;
  const then = bars.find((b) => b.date === p.basedOn)?.close;
  if (!then || !(then > 0)) return 1;
  const ratio = then / p.lastClose;
  const moved = Math.abs(ratio - 1);
  if (moved < SAME_PRICE) return 1;
  return hold > 1 || moved > SPLIT_LIKE ? ratio : 1;
}

/** Grades a plan on rescaled prices, and gives the fill and exit back on the plan's own scale. */
function gradeOn(p: ProposalRow, ratio: number, grade: (plan: ProposalRow) => Outcome): Outcome {
  if (ratio === 1) return grade(p);
  const o = grade({
    ...p,
    entryLow: p.entryLow * ratio,
    entryHigh: p.entryHigh * ratio,
    stop: p.stop * ratio,
    target1: p.target1 * ratio,
    target2: p.target2 * ratio,
    // The same money in the trade: a 2-for-1 split doubles the shares.
    shares: Math.round(p.shares / ratio),
  });
  const back = (x: number | null) => (x === null ? null : Math.round((x / ratio) * 10_000) / 10_000);
  return { ...o, fill: back(o.fill), exit: back(o.exit) };
}

export interface ReviewResult {
  graded: { proposal: ProposalRow; worst: Outcome; best: Outcome }[];
  skipped: string[];
  halted: boolean;
}

/**
 * Grades every logged idea whose session has finished: alerts, vetoed ideas and challengers' shadow
 * ideas alike, so the film room can see what the filters passed on. Then checks the drawdown halt.
 *
 * An idea spotted during the session is graded on minute bars from its alert on: the day's bar would
 * count price moves from before the idea existed (often its stop). Without minute bars it waits.
 */
export async function review(
  ledger: Ledger,
  config: DeskConfig,
  provider: DailyBarsProvider,
  now = new Date(),
  minutes: MinuteBarsProvider | null = null,
  holdOf: (recipeId: string) => number = () => 1,
): Promise<ReviewResult> {
  const open = ledger.ungraded();
  const result: ReviewResult = { graded: [], skipped: [], halted: false };
  if (open.length === 0) return result;

  const symbols = [...new Set(open.map((p) => p.symbol))];
  const earliest = open.map((p) => p.basedOn).sort()[0];
  const bars = new Map<string, Bar[]>();
  for (const symbol of symbols) {
    try {
      bars.set(symbol, completedBars(await provider.dailyBars(symbol, earliest), now));
    } catch (error) {
      if (!(error instanceof DataError)) throw error;
      result.skipped.push(`${symbol}: ${error.message}`);
    }
  }

  for (const p of open) {
    const after = bars.get(p.symbol)?.filter((b) => b.date > p.basedOn) ?? [];
    const next = after[0];
    if (!next) continue;
    // A swing idea waits until every session of its hold is in.
    const hold = spottedIntraday(p.id) ? 1 : holdOf(p.recipeId);
    if (after.length < hold) continue;
    let worst: Outcome;
    let best: Outcome;
    if (spottedIntraday(p.id)) {
      const graded = await gradeAfterAlert(p, next.date, config, minutes);
      if (typeof graded === "string") {
        result.skipped.push(graded);
        continue;
      }
      worst = graded;
      best = { ...graded, order: "best" };
    } else {
      const costs = gradingCosts(p.symbol, config);
      const ratio = rescaled(p, bars.get(p.symbol) ?? [], hold);
      worst = gradeOn(p, ratio, (plan) => gradeHold(p.id, plan, after, costs, "worst", hold));
      best = gradeOn(p, ratio, (plan) => gradeHold(p.id, plan, after, costs, "best", hold));
    }
    ledger.saveOutcome(worst);
    ledger.saveOutcome(best);
    result.graded.push({ proposal: p, worst, best });
  }

  const state = deskState(ledger, config, "", now);
  const drawdown = state.peakEquity > 0 ? (state.peakEquity - state.equity) / state.peakEquity : 0;
  if (drawdown >= config.risk.drawdownHaltPct / 100 && ledger.getState("halted") !== "on") {
    ledger.setState("halted", "on");
    ledger.logSafety("desk", `drawdown halt on: ${(drawdown * 100).toFixed(1)}% below the high`);
    result.halted = true;
  }
  return result;
}

/** An intraday idea's grade from the minutes after its alert, in their true order, or why it waits. */
async function gradeAfterAlert(
  p: ProposalRow,
  session: string,
  config: DeskConfig,
  minutes: MinuteBarsProvider | null,
): Promise<Outcome | string> {
  if (!minutes) return `${p.symbol}: intraday idea waits for minute bars`;
  try {
    const from = new Date(p.createdAt).getTime();
    const all = await minutes.minuteBars(p.symbol, session);
    if (all.length === 0) return `${p.symbol}: no minute bars for ${session} yet`;
    const after = all.filter((m) => new Date(m.t).getTime() >= from);
    const outBy = zonedInstant(session, outByFor(session, config.outBy, config.timezone), config.timezone);
    return (
      gradeMinutes(p.id, p, after, outBy, gradingCosts(p.symbol, config)) ?? {
        proposalId: p.id,
        order: "worst",
        tradeDate: session,
        status: "no_fill",
        fill: null,
        exit: null,
        r: 0,
        pnl: 0,
      }
    );
  } catch (error) {
    return `${p.symbol}: ${(error as Error).message}`;
  }
}

/** The desk's costs for grading one idea: crypto (a pair like "BTC/USD") pays no per-order stock minimum. */
export function gradingCosts(symbol: string, config: Pick<DeskConfig, "costs">): Costs {
  if (!symbol.includes("/") || !config.costs.commissionMinPerOrder) return config.costs;
  const { commissionMinPerOrder: _stocksOnly, ...rest } = config.costs;
  return rest;
}
