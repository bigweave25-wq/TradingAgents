import type { CaseAgainst, IvanOptions } from "../agents/ivan.ts";
import { RICO } from "../agents/rico.ts";
import { INTRADAY_SUFFIX } from "../core/buckets.ts";
import { isTradingDay, outByFor, wallClock, zonedInstant } from "../core/calendar.ts";
import { completedBars, newYorkNow } from "../core/clock.ts";
import type { Ledger } from "../core/db.ts";
import type { Alert, Bar, DeskConfig, Proposal, Recipe } from "../core/types.ts";
import type { LiveQuote, MinuteBarsProvider } from "../data/alpaca.ts";
import { type DailyBarsProvider, DataError } from "../data/provider.ts";
import { savedSector } from "../data/sec.ts";
import { inPlay, inPlayTag } from "../engine/inPlay.ts";
import { runSetup } from "../engine/setups.ts";
import type { ExecutionAdapter } from "../exec/adapter.ts";
import { PaperAdapter } from "../exec/paper.ts";
import type { OrderTicket } from "../exec/ticket.ts";
import { heldBack } from "../lab/moodGate.ts";
import { flips, LINK_FLIP, moonshotFlips } from "../risk/flip.ts";
import {
  carriedPositions,
  dropClones,
  linkedTo,
  type Position,
  todaysPositions,
  withOpenBars,
} from "../risk/linked.ts";
import { type Mood, moodBars, readMood } from "../risk/mood.ts";
import { type Regime, regimeOn, regimeVeto, trendFirst } from "../risk/regime.ts";
import { rule, ruleMoonshot } from "../risk/riskDesk.ts";
import { budgetOnly, highConvictionExtra, issueAlert, memoProvider } from "./morning.ts";
import { holdsOf } from "./review.ts";
import { isBenched } from "./selfReview.ts";
import { deskState, intradayRuling, morningPlaceHold } from "./state.ts";
import { type ClosedToday, closedToday, withClosedToday } from "./today.ts";

/** A quote older than this is not used: the free feed can go quiet on a thin name. */
const STALE_MINUTES = 30;
/** Before the open, trades are sparse, so a quote may be older. */
const STALE_PRE_MARKET_MINUTES = 60;

/** Before the open (thin prices, a plan for the regular session) or during the session. */
export type IntradayPhase = "pre-market" | "session";

export interface IntradayResult {
  /** Why nothing was scanned (closed, outside the window, switched off), or null when it ran. */
  skipped: string | null;
  alerts: Alert[];
  tickets: OrderTicket[];
  cases: (CaseAgainst | null)[];
  /** flips: what would have made each check say yes (risk/flip.ts), a learning aid only. */
  vetoed: { proposal: Proposal; reasons: string[]; flips?: string[] }[];
  /** Setups that fired on today's bar so far, new or not. */
  ideas: number;
  /** Ideas already logged today, by the morning scan or an earlier intraday run. */
  repeats: number;
  /** Ideas left out as clones of a stronger one: same rule, same side, prices moving as one (SPY, VOO). */
  clones?: number;
  /** A benched champion's same-day ideas, logged and graded in shadow, never alerted. */
  shadow?: number;
  dataErrors: string[];
  watchOnly: string | null;
  regime: Regime | null;
  /** On a trading day in the scan's window, no daily bars or no live prices at all: a data outage. */
  outage?: boolean;
}

/**
 * The scan during market hours, every 15 minutes or so. It runs the champion rules (and the moonshot
 * rule on Mo's short list) on each stock's daily bars with today's bar so far added at the end. A setup
 * that fires now plans an entry past today's high (or low) so far, for the rest of today only. Each
 * stock and rule gets at most one idea a day, and the Risk Desk's daily budget is shared with the
 * morning, so the phone hears only about new ideas, and not too many of them.
 */
export async function intradayScan(opts: {
  ledger: Ledger;
  config: DeskConfig;
  recipes: readonly Recipe[];
  provider: DailyBarsProvider;
  /** Today's bars so far, for many symbols at once (Alpaca's snapshots, or pre-market bars before the open). */
  live: (symbols: readonly string[], phase: IntradayPhase) => Promise<Map<string, LiveQuote>>;
  now?: Date;
  adapter?: ExecutionAdapter;
  ai?: Pick<IvanOptions, "apiKey" | "create" | "budget">;
  /** The moonshot recipe and Mo's latest short list. */
  moonshot?: { recipe: Recipe; symbols: readonly string[] };
  /** Minute bars, to settle today's alerts so far before the Risk Desk rules (flow/today.ts). */
  minutes?: MinuteBarsProvider;
}): Promise<IntradayResult> {
  const { ledger, config } = opts;
  const now = opts.now ?? new Date();
  const result: IntradayResult = {
    skipped: null,
    alerts: [],
    tickets: [],
    cases: [],
    vetoed: [],
    ideas: 0,
    repeats: 0,
    dataErrors: [],
    watchOnly: null,
    regime: null,
  };
  const settings = config.intraday;
  if (!settings) return { ...result, skipped: "the intraday scan is off (no intraday settings)" };
  const today = newYorkNow(now).date;
  if (!isTradingDay(today)) return { ...result, skipped: "the market is closed today" };
  const tz = config.timezone;
  const open = zonedInstant(today, "09:30", "America/New_York");
  const start = new Date(open.getTime() + settings.startAfterOpenMinutes * 60_000);
  const outBy = zonedInstant(today, outByFor(today, config.outBy, tz), tz);
  const end = new Date(outBy.getTime() - settings.stopBeforeOutByMinutes * 60_000);
  const preStart = settings.preMarketStart ? zonedInstant(today, settings.preMarketStart, tz) : null;
  let phase: IntradayPhase;
  if (preStart && now >= preStart && now < open) phase = "pre-market";
  else if (now >= start && now <= end) phase = "session";
  else
    return {
      ...result,
      skipped: `outside the intraday window (${preStart ? `pre-market from ${wallClock(preStart, tz)}, then ` : ""}${wallClock(start, tz)} to ${wallClock(end, tz)} ${config.timezoneLabel})`,
    };
  const preMarket = phase === "pre-market";
  const staleMinutes = preMarket ? STALE_PRE_MARKET_MINUTES : STALE_MINUTES;

  const adapter = opts.adapter ?? PaperAdapter.fromConfig(config);
  const provider = memoProvider(opts.provider);
  const ricoChampions = opts.recipes.filter(
    (r) => r.agent === RICO.name && r.status === "champion" && r.genes.anchor !== "open",
  );
  const champions = ricoChampions.filter((r) => !isBenched(ledger, r.id));
  // A benched champion never alerts, but its same-day ideas are still logged and graded in shadow.
  // They keep a record of their own, under the recipe's intraday id: the self-review reinstates it on its
  // morning ideas alone (flow/selfReview.ts).
  const benched = ricoChampions.filter((r) => isBenched(ledger, r.id));
  const moonSymbols = opts.moonshot && config.moonshot ? opts.moonshot.symbols : [];
  const symbols = [...new Set([...config.watchlist, ...moonSymbols])];

  const daily = new Map<string, Bar[]>();
  for (const symbol of symbols) {
    try {
      daily.set(symbol, completedBars(await provider.dailyBars(symbol), now));
    } catch (error) {
      if (!(error instanceof DataError)) throw error;
      result.dataErrors.push(`${symbol}: ${error.message}`);
    }
  }
  const session =
    [...daily.values()]
      .map((b) => b.at(-1)?.date ?? "")
      .sort()
      .at(-1) || null;
  if (!session) return { ...result, skipped: "no market data", outage: true };

  let quotes: Map<string, LiveQuote>;
  try {
    quotes = await opts.live(symbols, phase);
  } catch (error) {
    if (!(error instanceof DataError)) throw error;
    return { ...result, skipped: `no live prices: ${error.message}`, outage: true };
  }

  let mood: Mood | null = null;
  if (config.regime) {
    const { symbol, days } = config.regime;
    let spy = daily.get(symbol);
    if (!spy)
      try {
        spy = completedBars(await provider.dailyBars(symbol), now);
      } catch (error) {
        if (!(error instanceof DataError)) throw error;
      }
    result.regime = spy ? regimeOn(symbol, spy, days, session) : null;
    // Every idea this run records is tagged with the mood of its signal day (risk/mood.ts).
    try {
      mood = readMood(
        ledger,
        await moodBars(provider, symbol, session, days, now, spy),
        days,
        session,
        symbol,
      );
    } catch (error) {
      if (!(error instanceof DataError)) throw error;
    }
  }
  // Today's alerts that are already over (the whole position out, or an entry that expired) count now, not
  // only after the evening review: the daily stop, the 2-losses rule, no re-entry after a stop and the
  // day-trade cap have to work during the session.
  let closed: ClosedToday[] = [];
  if (!preMarket && opts.minutes) {
    const settled = await closedToday(ledger, config, session, today, now, opts.minutes);
    closed = settled.closed;
    for (const e of settled.skipped) result.dataErrors.push(`today's result unknown: ${e}`);
  }
  const holdOf = holdsOf(opts.recipes);
  const state = withClosedToday(deskState(ledger, config, session, now, holdOf), closed);
  if (result.regime) state.trend = result.regime.trend;
  // Open positions, for the linked-trade check: carried multi-day trades and today's alerts so far.
  const held: Position[] = [
    ...carriedPositions(ledger, session, holdOf),
    ...todaysPositions(ledger, session),
  ];
  const { bars: linkBars, errors } = await withOpenBars(daily, held, async (s) =>
    completedBars(await provider.dailyBars(s), now),
  );
  result.dataErrors.push(...errors);
  const linked = (p: Proposal) =>
    linkedTo(p, held, linkBars, (s) => savedSector(ledger, s), config.risk.maxCorrelation);
  const runId = ledger.startRun("intraday", `${phase} after ${session}`);
  const spottedAt = wallClock(now, tz);

  const plans: { recipe: Recipe; symbols: readonly string[]; moonshot: boolean; shadow?: boolean }[] = [
    // A champion the mood gate holds back in today's mood plans nothing here; the morning grades it in shadow.
    ...champions
      .filter((recipe) => !heldBack(ledger, config, recipe.id, mood?.label))
      .map((recipe) => ({ recipe, symbols: config.watchlist, moonshot: false })),
    ...benched.map((recipe) => ({ recipe, symbols: config.watchlist, moonshot: false, shadow: true })),
    ...(opts.moonshot && config.moonshot
      ? [{ recipe: opts.moonshot.recipe, symbols: moonSymbols, moonshot: true }]
      : []),
  ];
  const candidates: {
    proposal: Proposal;
    moonshot: boolean;
    shadow: boolean;
    recipe: Recipe;
    bars: Bar[];
    hot: boolean;
  }[] = [];
  for (const plan of plans) {
    for (const symbol of plan.symbols) {
      const series = daily.get(symbol);
      const quote = quotes.get(symbol);
      if (!series || series.at(-1)?.date !== session || !quote) continue;
      if (quote.today.date !== today) continue;
      if (now.getTime() - new Date(quote.at).getTime() > staleMinutes * 60_000) {
        result.dataErrors.push(
          `${symbol}: last trade at ${wallClock(new Date(quote.at), tz)}, too old to use`,
        );
        continue;
      }
      const withToday = [...series, quote.today];
      const idea = runSetup(symbol, withToday, plan.recipe);
      if (!idea) continue;
      result.ideas++;
      const id = `${plan.recipe.id}${INTRADAY_SUFFIX}`;
      // The morning already planned this stock with this rule, or an earlier run spotted it: not new.
      if (ledger.hasProposal(id, symbol, session) || ledger.hasProposal(plan.recipe.id, symbol, session)) {
        result.repeats++;
        continue;
      }
      // The entry has to be still ahead of the price, or it's a chase.
      const ahead = idea.side === "long" ? idea.entryLow > quote.last : idea.entryHigh < quote.last;
      if (!ahead) continue;
      const play = inPlay(series, quote.today);
      const tag = play?.inPlay ? `${inPlayTag(play)}; ` : "";
      candidates.push({
        proposal: {
          ...idea,
          recipeId: id,
          basedOn: session,
          lastClose: quote.last,
          why: preMarket
            ? `spotted before the open on thin pre-market prices: ${tag}${idea.why}`
            : `spotted during the session on today's bar so far: ${tag}${idea.why}`,
          id: `${session}:${symbol}:${id}`,
          runId,
        },
        moonshot: plan.moonshot,
        shadow: plan.shadow ?? false,
        recipe: plan.recipe,
        bars: withToday,
        hot: play?.inPlay ?? false,
      });
    }
  }
  // Same-day mode: the day's movers ("in play") first, then strongest first, as in the morning, so
  // the shared daily budget goes to the stocks most likely to move before the out-by time.
  candidates.sort(
    (a, b) =>
      Number(b.hot) - Number(a.hot) ||
      b.proposal.score - a.proposal.score ||
      a.proposal.symbol.localeCompare(b.proposal.symbol),
  );
  // One rule on one side of funds that move as one (SPY, VOO, IVV, VTI) is one bet: keep the strongest.
  const { kept, dropped: clones } = dropClones(
    candidates.map((c) => ({
      ...c,
      symbol: c.proposal.symbol,
      side: c.proposal.side,
      recipeId: c.proposal.recipeId,
    })),
    (c) => c.bars,
  );
  if (clones.length) result.clones = clones.length;
  // The trend dial: ideas on the trend's side first.
  const ordered = trendFirst(kept, result.regime ?? null);

  // Intraday ideas share the daily budget with the morning plans and may use only their share of it;
  // before the open they also leave the morning plans a day-trade place (flow/state.ts).
  for (const c of ordered) {
    const { proposal } = c;
    if (ledger.hasProposal(proposal.recipeId, proposal.symbol, session)) continue;
    const ruled = intradayRuling(state, config);
    if (c.shadow) {
      // Logged and graded only: no alert, no ticket, and none of the day's budget or places.
      ledger.addProposal(proposal, rule(proposal, ruled.state, ruled.config).shares, "shadow");
      ledger.addVerdict({
        proposalId: proposal.id,
        by: "desk",
        kind: "comment",
        reason: "champion benched by the self-review: graded in shadow, never alerted",
      });
      result.shadow = (result.shadow ?? 0) + 1;
      continue;
    }
    const ruling = c.moonshot
      ? ruleMoonshot(proposal, state, config)
      : rule(proposal, ruled.state, ruled.config);
    result.watchOnly ??= ruling.watchOnly;
    const mood = result.regime ? regimeVeto(proposal.side, result.regime, state.longsToday ?? 0) : null;
    const link = linked(proposal);
    const place = preMarket && !c.moonshot ? morningPlaceHold(state, config) : null;
    if (!c.moonshot && !ruling.approved && !mood && !link && !place && budgetOnly(ruling)) {
      const ctx = {
        ledger,
        config,
        adapter,
        now,
        state,
        regime: result.regime,
        result,
        ...(opts.ai ? { ai: opts.ai } : {}),
      };
      const extra = await highConvictionExtra(ctx, proposal, c.bars);
      if (extra) {
        await issueAlert(ctx, proposal, extra.ruling, c.bars, {
          recipeName: `${c.recipe.name}, ${preMarket ? "pre-market" : "intraday"}`,
          agents: "Rico",
          bucket: "intraday",
          spottedAt,
          ...(preMarket ? { preMarket: true } : {}),
          against: extra.against,
          extra: true,
          recipe: c.recipe,
        });
        state.alertsToday++;
        state.intradayAlertsToday = (state.intradayAlertsToday ?? 0) + 1;
        state.openDayTrades?.add(proposal.id);
        held.push(proposal);
        continue;
      }
    }
    if (!ruling.approved || mood || link || place) {
      ledger.addProposal(proposal, ruling.shares, "vetoed");
      const reasons = [
        ...ruling.vetoes,
        ...(mood ? [mood] : []),
        ...(link ? [link] : []),
        ...(place ? [place] : []),
      ];
      ledger.addVerdict({
        proposalId: proposal.id,
        by: "risk-desk",
        kind: "veto",
        reason: reasons.join("; "),
      });
      result.vetoed.push({
        proposal,
        reasons,
        flips: [
          ...(c.moonshot
            ? moonshotFlips(proposal, state, config, result.regime ?? null)
            : flips(proposal, state, config, 1, result.regime ?? null)),
          ...(link ? [LINK_FLIP] : []),
        ],
      });
      continue;
    }
    await issueAlert(
      {
        ledger,
        config,
        adapter,
        now,
        state,
        regime: result.regime,
        result,
        ...(opts.ai ? { ai: opts.ai } : {}),
      },
      proposal,
      ruling,
      c.bars,
      {
        recipeName: `${c.recipe.name}, ${preMarket ? "pre-market" : "intraday"}`,
        agents: c.moonshot ? "Mo" : "Rico",
        bucket: c.moonshot ? "moonshot" : "intraday",
        recipe: c.recipe,
        spottedAt,
        ...(preMarket ? { preMarket: true } : {}),
      },
    );
    if (c.moonshot) state.moonshotsToday = (state.moonshotsToday ?? 0) + 1;
    else {
      state.alertsToday++;
      state.intradayAlertsToday = (state.intradayAlertsToday ?? 0) + 1;
      state.openDayTrades?.add(proposal.id);
    }
    held.push(proposal);
  }
  ledger.finishRun(
    runId,
    result.ideas === 0
      ? `ran (${phase}): no setups on today's prices`
      : `ran (${phase}): ${result.alerts.length} alerts, ${result.vetoed.length} vetoed, ${result.repeats} repeats${result.shadow ? `, ${result.shadow} shadow` : ""}`,
  );
  return result;
}
