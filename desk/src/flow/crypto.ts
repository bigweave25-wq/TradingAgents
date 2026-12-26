import { CRYPTO_SUFFIX, FUTURES_SUFFIX } from "../core/buckets.ts";
import { completedBars } from "../core/clock.ts";
import type { Ledger } from "../core/db.ts";
import type { Bar, DeskConfig, Proposal, Recipe } from "../core/types.ts";
import { type DailyBarsProvider, DataError } from "../data/provider.ts";
import { averageRangePct, DEFAULT_MIN_RANGE_PCT } from "../data/universe.ts";
import { runSetup } from "../engine/setups.ts";
import { type CouncilRun, councilScan } from "../lab/council.ts";
import { linkedTo, type Position } from "../risk/linked.ts";
import { moodBars, readMood } from "../risk/mood.ts";
import { shortsOff, stopTooTight } from "../risk/riskDesk.ts";
import { panelLine } from "./panel.ts";
import { holdsOf, type ReviewResult, review } from "./review.ts";
import { isBenched } from "./selfReview.ts";

export interface SideIdea {
  proposal: Proposal;
  /** Coins to six decimals for crypto (it trades in fractions); whole shares for an ETF stand-in. */
  quantity: number;
  riskDollars: number;
  text: string;
}

export interface SideResult {
  review: ReviewResult;
  /** The last finished day the ideas were drawn from. */
  day: string | null;
  ideas: SideIdea[];
  /** Logged and graded, but not sent: over the day's budget, too small to size, or from a benched champion. */
  logged: number;
  repeats: number;
  /** Futures ideas left out because the stop sat under the minimum distance from the entry. */
  tooTight: number;
  dataErrors: string[];
  /** Why nothing is sent today, if so: the kill switch, the drawdown halt or unread taps. */
  stopped: string | null;
  /** The crypto council's shadow vote (crypto only; null without crypto members). */
  council?: CouncilRun | null;
}

/** One asset class scanned outside the stock desk, with its own record and its own small budget. */
interface SideClass {
  kind: "crypto" | "futures";
  suffix: string;
  symbols: readonly string[];
  /** What each symbol stands for, shown in the alert (the futures a stand-in ETF tracks). */
  names: ReadonlyMap<string, string>;
  riskPerTradePct: number;
  maxPerDay: number;
  /** Crypto trades in fractions; ETFs in whole shares. */
  fractional: boolean;
  /** Crypto days are UTC days and the provider drops the one still trading; ETFs follow New York. */
  newYorkSessions: boolean;
  /**
   * ETF stand-ins are judged by dollars traded a day, not shares: the stock floor's worth ($5 x 1,000,000
   * shares, $5M a day by default). A stand-in under it gets no idea.
   */
  dollarFloor?: boolean;
  title: string;
  forDay: (day: string) => string;
  footer: string;
}

const price = (p: number) =>
  `$${p.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: p < 1 ? 6 : 2 })}`;

/**
 * The crypto desk: the champion recipes run over each pair's finished UTC days, once a day after
 * midnight UTC. Crypto trades every day, so its ideas are for the next UTC day and are graded on that
 * day's bar, like a day trade. They keep their own record: no paper ticket, no money-gate count, and
 * their P&L never touches the stock account or its stops. Paper only; nothing is ordered anywhere.
 */
export function cryptoScan(opts: ScanOpts): Promise<SideResult> {
  const c = opts.config.crypto;
  return sideScan(opts, {
    kind: "crypto",
    suffix: CRYPTO_SUFFIX,
    symbols: c?.symbols ?? [],
    names: new Map(),
    riskPerTradePct: c?.riskPerTradePct ?? 0,
    maxPerDay: c?.maxPerDay ?? 0,
    fractional: true,
    newYorkSessions: false,
    title: "CRYPTO IDEA (paper, own record)",
    forDay: (day) => `For the UTC day after ${day}; out by the end of that day.`,
    footer: "Paper only: nothing is ordered. Crypto keeps its own record, outside the money gate.",
  });
}

/**
 * Futures and commodities, through ETF stand-ins: the free data plans carry no futures prices, so each
 * market is followed through a liquid ETF that tracks it (gold through GLD, crude through USO, and so
 * on), and every alert says so. Same rules as crypto: champion recipes, the next session, graded on
 * that day's bar, their own record outside the stock account and the money gate. Paper only.
 */
export function futuresScan(opts: ScanOpts): Promise<SideResult> {
  const f = opts.config.futures;
  const names = new Map(Object.entries(f?.standIns ?? {}));
  return sideScan(opts, {
    kind: "futures",
    suffix: FUTURES_SUFFIX,
    symbols: [...names.keys()],
    names,
    riskPerTradePct: f?.riskPerTradePct ?? 0,
    maxPerDay: f?.maxPerDay ?? 0,
    fractional: false,
    newYorkSessions: true,
    dollarFloor: true,
    title: "FUTURES/COMMODITY IDEA (paper, own record, ETF stand-in)",
    forDay: (day) => `For the session after ${day}; out by the out-by time.`,
    footer:
      "Paper only: nothing is ordered. An ETF stands in for the futures market (no free futures prices); its own record, outside the money gate.",
  });
}

/** Average dollars traded a day over the last 20 sessions, or null with fewer bars. */
export function dollarVolume(bars: readonly Bar[]): number | null {
  const last = bars.slice(-20);
  if (last.length < 20) return null;
  return last.reduce((sum, b) => sum + b.close * b.volume, 0) / 20;
}

/**
 * An ETF stand-in's setup, with the share-count floor swapped for the same floor in dollars: a stand-in
 * that trades fewer shares at a higher price can qualify, and one trading under $5M a day never does.
 * A stand-in that barely moves (a short-Treasury fund such as SHY, about 0.1% a day) gets no idea either,
 * the same range floor the stock scan list uses: its stop would sit cents away and the cost alone would
 * be several R.
 */
export function standInSetup(
  symbol: string,
  bars: Bar[],
  recipe: Recipe,
  minRangePct: number = DEFAULT_MIN_RANGE_PCT,
) {
  const g = recipe.genes;
  const dollars = dollarVolume(bars);
  if (dollars === null || dollars < g.minPrice * g.minAvgVolume) return null;
  if (averageRangePct(bars.slice(-20)) < minRangePct) return null;
  return runSetup(symbol, bars, { ...recipe, genes: { ...g, minAvgVolume: 0 } });
}

/** A pair must trade at least this many times the desk's largest position, in dollars a day. */
export const CRYPTO_POSITION_MULTIPLE = 4;

/**
 * A crypto pair's setup. Pairs skip the share floors (coins trade in fractions, and a day's volume is
 * counted in coins), but a thin pair still gets no idea: over the last 20 days it must trade, in dollars,
 * at least 4 times the largest position the desk could size ($50,000 a day on a $50,000 account at 25%).
 */
export function cryptoSetup(symbol: string, bars: Bar[], recipe: Recipe, config: DeskConfig) {
  const dollars = dollarVolume(bars);
  const floor = (CRYPTO_POSITION_MULTIPLE * config.account.size * config.risk.maxPositionPct) / 100;
  if (dollars === null || dollars < floor) return null;
  return runSetup(symbol, bars, recipe);
}

interface ScanOpts {
  ledger: Ledger;
  config: DeskConfig;
  recipes: readonly Recipe[];
  provider: DailyBarsProvider;
  now?: Date;
  /** Why nothing may be sent this run though the switches are off (your taps could not be read). */
  stopped?: string | null;
}

async function sideScan(opts: ScanOpts, cls: SideClass): Promise<SideResult> {
  const { ledger, config } = opts;
  const now = opts.now ?? new Date();
  const reviewed = await review(ledger, config, opts.provider, now, null, holdsOf(opts.recipes));
  const result: SideResult = {
    review: reviewed,
    day: null,
    ideas: [],
    logged: 0,
    repeats: 0,
    tooTight: 0,
    dataErrors: [...reviewed.skipped],
    stopped: null,
  };
  if (cls.symbols.length === 0) return result;

  const bars = new Map<string, Bar[]>();
  for (const symbol of cls.symbols) {
    try {
      const series = await opts.provider.dailyBars(symbol);
      bars.set(symbol, cls.newYorkSessions ? completedBars(series, now) : series);
    } catch (error) {
      if (!(error instanceof DataError)) throw error;
      result.dataErrors.push(`${symbol}: ${error.message}`);
    }
  }
  const day =
    [...bars.values()]
      .map((b) => b.at(-1)?.date ?? "")
      .sort()
      .at(-1) || null;
  result.day = day;
  if (!day) return result;

  // The stock market's mood (SPY's) on the idea's day tags these ideas too: crypto and commodities still
  // trade in its weather, and one mood for every book keeps the report comparable (risk/mood.ts).
  if (config.regime)
    try {
      const { symbol, days } = config.regime;
      readMood(ledger, await moodBars(opts.provider, symbol, day, days, now), days, day, symbol);
    } catch (error) {
      if (!(error instanceof DataError)) throw error;
      result.dataErrors.push(`${config.regime.symbol}: ${error.message}; ideas tagged with an unknown mood`);
    }

  if (opts.stopped) result.stopped = opts.stopped;
  else if (ledger.getState("kill_switch") === "on") result.stopped = "kill switch is on";
  else if (ledger.getState("halted") === "on") result.stopped = "the desk is halted";

  const runId = ledger.startRun(cls.kind, `day after ${day}`);
  // The crypto members the lab seated vote here, in shadow, as the stock members do each morning.
  if (cls.kind === "crypto")
    result.council = councilScan({ ledger, config, bars, runId, session: day, market: "crypto" });
  const champions = opts.recipes.filter((r) => r.agent === "rico" && r.status === "champion");
  const ideas = champions
    .flatMap((recipe) =>
      [...bars]
        .filter(([, series]) => series.at(-1)?.date === day)
        .map(([symbol, series]) =>
          cls.dollarFloor
            ? standInSetup(symbol, series, recipe, opts.config.universe?.minRangePct)
            : cryptoSetup(symbol, series, recipe, config),
        ),
    )
    .filter((i) => i !== null)
    .sort((a, b) => b.score - a.score || a.symbol.localeCompare(b.symbol));

  // What this lane has already sent for the day, by an earlier run too: the count for the budget, and the
  // positions a new idea must not double.
  const sent: Position[] = ledger
    .proposals()
    .filter((p) => p.basedOn === day && p.recipeId.endsWith(cls.suffix) && p.status === "alerted")
    .map((p) => ({ symbol: p.symbol, side: p.side }));
  let budget = Math.max(0, cls.maxPerDay - sent.length);
  const symbolsToday = new Set(sent.map((p) => p.symbol));
  const riskDollars = (config.account.size * cls.riskPerTradePct) / 100;
  const maxValue = (config.account.size * config.risk.maxPositionPct) / 100;
  for (const idea of ideas) {
    const recipeId = `${idea.recipeId}${cls.suffix}`;
    if (ledger.hasProposal(recipeId, idea.symbol, idea.basedOn)) {
      result.repeats++;
      continue;
    }
    const proposal: Proposal = { ...idea, recipeId, id: `${idea.basedOn}:${idea.symbol}:${recipeId}`, runId };
    const far = proposal.side === "long" ? proposal.entryHigh : proposal.entryLow;
    // The Risk Desk's minimum-stop rule, which this lane does not pass through: a stop only cents away
    // makes the round-trip cost several R, so the idea is not logged at all (it would only skew the record).
    if (cls.kind === "futures" && stopTooTight(far, proposal.stop, config.risk.minStopPct)) {
      result.tooTight++;
      continue;
    }
    const perUnit = Math.abs(far - proposal.stop);
    const raw = perUnit > 0 ? Math.min(riskDollars / perUnit, maxValue / far) : 0;
    const quantity = cls.fractional ? Math.floor(raw * 1e6) / 1e6 : Math.floor(raw);
    // The bench holds here too: a benched champion's idea is logged and graded, and leaves the day's budget
    // and the pair or fund to the champions still in play.
    if (isBenched(ledger, idea.recipeId)) {
      ledger.addProposal(proposal, quantity, "shadow");
      ledger.addVerdict({
        proposalId: proposal.id,
        by: "risk-desk",
        kind: "comment",
        reason: `${cls.kind}: champion benched by the self-review, graded in shadow, never alerted`,
      });
      result.logged++;
      continue;
    }
    const noShorts = proposal.side === "short" ? shortsOff(config) : null;
    // The linked-trade rule of the stock scans: two crude-oil funds bought together are one bet at twice
    // the size. Only this lane's own ideas of the day count; the stock account keeps its own check.
    const link = linkedTo(proposal, sent, bars, () => null, config.risk.maxCorrelation);
    const send =
      budget > 0 &&
      quantity > 0 &&
      !symbolsToday.has(proposal.symbol) &&
      !result.stopped &&
      !noShorts &&
      !link;
    ledger.addProposal(proposal, quantity, send ? "alerted" : "shadow");
    ledger.addVerdict({
      proposalId: proposal.id,
      by: "risk-desk",
      kind: "comment",
      reason: send
        ? `${cls.kind}, own record: ${quantity} at $${(quantity * perUnit).toFixed(2)} risk`
        : noShorts
          ? `${cls.kind}: ${noShorts}, graded in shadow`
          : quantity <= 0
            ? `${cls.kind}: too small to size`
            : link
              ? `${cls.kind}: ${link}, graded in shadow`
              : `${cls.kind}: over today's budget, graded in shadow`,
    });
    if (!send) {
      result.logged++;
      continue;
    }
    budget--;
    symbolsToday.add(proposal.symbol);
    sent.push({ symbol: proposal.symbol, side: proposal.side });
    // The bars and recipe it was drawn from, so `desk replay` can show it again (stand-ins: with the
    // share floor off, as standInSetup ran it).
    const recipe = champions.find((r) => r.id === idea.recipeId);
    const series = bars.get(proposal.symbol);
    if (recipe && series)
      ledger.saveSnapshot(
        proposal.id,
        cls.dollarFloor ? { ...recipe, genes: { ...recipe.genes, minAvgVolume: 0 } } : recipe,
        series,
      );
    const verb = proposal.side === "long" ? "BUY" : "SELL SHORT";
    const stands = cls.names.get(proposal.symbol);
    const text = [
      `${cls.title}: ${verb} ${proposal.symbol}${stands ? ` (stand-in for ${stands})` : ""}`,
      `Entry ${price(proposal.entryLow)} to ${price(proposal.entryHigh)}, stop ${price(proposal.stop)}`,
      `Targets ${price(proposal.target1)} then ${price(proposal.target2)}`,
      `Size ${quantity}${cls.fractional ? "" : " shares"} (${price(quantity * perUnit)} at risk, ${cls.riskPerTradePct}% of the $${config.account.size.toLocaleString("en-US")} paper account)`,
      cls.forDay(day),
      `Why: ${proposal.why}`,
      cls.footer,
    ].join("\n");
    result.ideas.push({ proposal, quantity, riskDollars: quantity * perUnit, text });
  }
  // The strategy panel's count, once every champion has logged its view of the day.
  const all = ledger.proposals();
  for (const idea of result.ideas) {
    const row = ledger.proposal(idea.proposal.id);
    if (row) idea.text = `${idea.text}\n${panelLine(all, row)}`;
  }
  ledger.finishRun(
    runId,
    ideas.length === 0
      ? `ran: no ${cls.kind} setups`
      : `${result.ideas.length} ${cls.kind} ideas, ${result.logged} logged only, ${result.repeats} repeats${result.tooTight ? `, ${result.tooTight} left out (stop too close)` : ""}`,
  );
  return result;
}
