import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type CaseAgainst, caseAgainst, caseLine, type IvanOptions } from "../agents/ivan.ts";
import {
  QUANT_ALERT_STATUSES,
  QUANT_SUMMARY_KEY,
  quantPaths,
  quantProposal,
  quantRecipeId,
  quantSummary,
  readQuantPicks,
} from "../agents/quinn.ts";
import { ricoPropose } from "../agents/rico.ts";
import { type Bucket, INTRADAY_SUFFIX } from "../core/buckets.ts";
import {
  holidayName,
  isTradingDay,
  nextTradingDay,
  outByFor,
  wallClock,
  zonedInstant,
} from "../core/calendar.ts";
import { clockLabel, completedBars, dayLabel, newYorkNow } from "../core/clock.ts";
import type { Ledger } from "../core/db.ts";
import type { Alert, Bar, DeskConfig, Proposal, Recipe } from "../core/types.ts";
import { type DailyBarsProvider, DataError } from "../data/provider.ts";
import { savedSector } from "../data/sec.ts";
import { rangeLine } from "../engine/range.ts";
import { type Idea, runSetup } from "../engine/setups.ts";
import type { ExecutionAdapter } from "../exec/adapter.ts";
import { fileTicket, type SettleResult, settleTickets } from "../exec/engine.ts";
import { PaperAdapter } from "../exec/paper.ts";
import { buildTicket, type OrderTicket } from "../exec/ticket.ts";
import { type CouncilRun, councilRecipes, councilScan } from "../lab/council.ts";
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
import { optionsIdea, type Regime, regimeLine, regimeOn, regimeVeto, trendFirst } from "../risk/regime.ts";
import { type DeskState, type RiskRuling, rule, ruleMoonshot, shortsOff } from "../risk/riskDesk.ts";
import { settledCashLine } from "../risk/settled.ts";
import { formatAlert } from "./alert.ts";
import { MIN_GRADED, recipeRecord } from "./record.ts";
import { holdsOf, type ReviewResult, review } from "./review.ts";
import { isBenched, type SelfReviewNote, selfReview } from "./selfReview.ts";
import { deskState } from "./state.ts";

export interface ScanResult {
  review: ReviewResult;
  /** Paper tickets played out this run. */
  execution: SettleResult;
  session: string | null;
  alerts: Alert[];
  /** The paper ticket filed for each alert, in the same order. */
  tickets: OrderTicket[];
  /** Champion ideas the Risk Desk turned down, with why. */
  /** flips: what would have made each check say yes (risk/flip.ts), a learning aid only. */
  vetoed: { proposal: Proposal; reasons: string[]; flips?: string[] }[];
  /** Challengers' ideas, logged in shadow. */
  shadow: number;
  /** Ideas already logged by an earlier scan of the same session. */
  repeats: number;
  /** Ideas left out as clones of a stronger one: same rule, same side, prices moving as one (SPY, VOO). */
  clones?: number;
  dataErrors: string[];
  watchOnly: string | null;
  alertFile: string | null;
  /** Why no scan ran today: the market is closed (a holiday's name, or "weekend"). */
  closed: string | null;
  /** Hank's market mood this run, when it could be checked. */
  regime: Regime | null;
  /** The market mood (trend dial and how wild SPY is) of the session the ideas are drawn from. */
  mood?: Mood | null;
  /** Champion ideas the mood gate held back (graded in shadow), with why. */
  heldBack?: { proposal: Proposal; reason: string }[];
  /** Ivan's case against each alert, in the same order as `alerts` (null where he didn't run). */
  cases: (CaseAgainst | null)[];
  /** What the self-review changed or flagged this run (benched, reinstated, drifting, promotion). */
  selfReview: SelfReviewNote[];
  /** Moonshot names whose price agreed (a setup), alerted or not. */
  moonshotIdeas: number;
  /** The council's shadow run (lab/council.ts), when it has members. */
  council?: CouncilRun | null;
  /** Quinn's picks this run (agents/quinn.ts), when the quant block is on in desk.json. */
  quant?: QuantRun | null;
  /**
   * Set when the scan ran too late to plan today's session (past the last entry time, before today's
   * bar is final): grading and settling still ran, but no idea was made. GitHub can deliver a timed
   * run hours late, and a morning plan for a session that is nearly over would be stale.
   */
  tooLate?: string;
}

/**
 * The morning run: grade what finished, then Rico proposes, the Risk Desk rules, and approved champion
 * ideas become alerts. Every idea is logged, whatever happens to it. Nothing is ever ordered.
 */
/**
 * Planned already for this session: by an earlier morning scan, or by a pre-market or same-day run that
 * alerted it. A same-day idea that was only logged (its strategy was benched, or the Risk Desk turned it
 * down) reached nobody, so it doesn't stand in the way of the morning plan.
 */
function alreadyPlanned(
  ledger: Ledger,
  idea: { recipeId: string; symbol: string; basedOn: string },
): boolean {
  return (
    ledger.hasProposal(idea.recipeId, idea.symbol, idea.basedOn) ||
    ledger.hasAlerted(`${idea.recipeId}${INTRADAY_SUFFIX}`, idea.symbol, idea.basedOn)
  );
}

export async function morningScan(opts: {
  ledger: Ledger;
  config: DeskConfig;
  recipes: readonly Recipe[];
  provider: DailyBarsProvider;
  alertsDir: string;
  now?: Date;
  /** Where tickets go. Paper only; defaults to the paper adapter. */
  adapter?: ExecutionAdapter;
  /** Ivan's API key (or a stand-in for tests). Without one, alerts go out without the case against. */
  ai?: Pick<IvanOptions, "apiKey" | "create" | "budget">;
  /** Mo's short list and the moonshot recipe; moonshots are skipped without it. */
  moonshot?: { recipe: Recipe; symbols: readonly string[]; notes?: Iterable<[string, string]> };
}): Promise<ScanResult> {
  const { ledger, config, recipes } = opts;
  const now = opts.now ?? new Date();
  const adapter = opts.adapter ?? PaperAdapter.fromConfig(config);
  const provider = memoProvider(opts.provider);
  const reviewed = await review(
    ledger,
    config,
    provider,
    now,
    null,
    holdsOf([...recipes, ...councilRecipes(ledger)]),
  );
  const execution = await settleTickets(ledger, adapter, provider, now);

  const dataErrors = [...new Set([...reviewed.skipped, ...execution.skipped])];
  const today = newYorkNow(now).date;
  if (!isTradingDay(today)) {
    // Grading and the paper engine still run; no plans are made for a day the market is shut.
    return {
      review: reviewed,
      execution,
      session: null,
      alerts: [],
      tickets: [],
      vetoed: [],
      shadow: 0,
      repeats: 0,
      dataErrors,
      watchOnly: null,
      alertFile: null,
      closed: holidayName(today) ?? "weekend",
      regime: null,
      cases: [],
      selfReview: [],
      moonshotIdeas: 0,
    };
  }

  const bars = new Map<string, Bar[]>();
  for (const symbol of config.watchlist) {
    try {
      bars.set(symbol, completedBars(await provider.dailyBars(symbol), now));
    } catch (error) {
      if (!(error instanceof DataError)) throw error;
      dataErrors.push(`${symbol}: ${error.message}`);
    }
  }
  // The session the alerts are for follows the latest finished session. A symbol whose data stops
  // earlier is left out rather than planned from stale bars.
  const session =
    [...bars.values()]
      .map((b) => b.at(-1)?.date ?? "")
      .sort()
      .at(-1) || null;
  for (const [symbol, series] of bars) {
    if (series.at(-1)?.date !== session) {
      dataErrors.push(`${symbol}: no bar for ${session}, left out`);
      bars.delete(symbol);
    }
  }

  const result: ScanResult = {
    review: reviewed,
    execution,
    session,
    alerts: [],
    tickets: [],
    vetoed: [],
    shadow: 0,
    repeats: 0,
    dataErrors,
    watchOnly: null,
    alertFile: null,
    closed: null,
    regime: null,
    cases: [],
    selfReview: [],
    moonshotIdeas: 0,
  };
  if (!session) return result;
  // The plans are for the session after `session`. When that is today and the last entry time has
  // passed, it is too late to plan: an evening run (once today's bar is final) plans tomorrow instead.
  if (nextTradingDay(session) === today) {
    const tz = config.timezone;
    const outBy = zonedInstant(today, outByFor(today, config.outBy, tz), tz);
    const lastEntry = new Date(outBy.getTime() - (config.intraday?.stopBeforeOutByMinutes ?? 30) * 60_000);
    if (now >= lastEntry) {
      result.tooLate = `the last entry time for today (${clockLabel(wallClock(lastEntry, tz))} ${config.timezoneLabel}) has passed`;
      return result;
    }
  }
  result.selfReview = selfReview(ledger, recipes, now);

  if (config.regime) {
    const { symbol, days } = config.regime;
    try {
      const spy = bars.get(symbol) ?? completedBars(await provider.dailyBars(symbol), now);
      result.regime = regimeOn(symbol, spy, days, session);
      if (!result.regime) dataErrors.push(`${symbol}: under ${days} days of prices, market mood not checked`);
      // Every idea this run records is tagged with the mood of its signal day (risk/mood.ts).
      result.mood = readMood(
        ledger,
        await moodBars(provider, symbol, session, days, now, spy),
        days,
        session,
        symbol,
      );
    } catch (error) {
      if (!(error instanceof DataError)) throw error;
      dataErrors.push(`${symbol}: ${error.message}; market mood not checked`);
    }
  }
  const regime = result.regime;
  const todayMood = result.mood?.label ?? null;

  const runId = ledger.startRun("scan", `session after ${session}`);
  const holdOf = holdsOf([...recipes, ...councilRecipes(ledger)]);
  // Every alert out today counts, the pre-market run's included: it may use only its share of the daily
  // budget and of the open day-trade places (flow/state.ts), so the morning keeps the rest.
  const state = deskState(ledger, config, session, now, holdOf);
  if (regime) state.trend = regime.trend;
  const byId = new Map(recipes.map((r) => [r.id, r]));
  // Open positions, for the linked-trade check: carried multi-day trades, today's alerts already out
  // (an earlier run, or the pre-market scan), plus today's alerts as issued.
  const open: Position[] = [
    ...carriedPositions(ledger, session, holdsOf([...recipes, ...councilRecipes(ledger)])),
    ...todaysPositions(ledger, session),
  ];
  const { bars: linkBars, errors: linkErrors } = await withOpenBars(bars, open, async (s) =>
    completedBars(await provider.dailyBars(s), now),
  );
  dataErrors.push(...linkErrors);

  // The trend dial: ideas on the trend's side get the day's alerts first.
  // One rule on one side of funds that move as one (SPY, VOO, IVV, VTI) is one bet: keep the strongest.
  const { kept: ricoIdeas, dropped: clones } = dropClones(ricoPropose(bars, recipes), bars);
  if (clones.length) result.clones = clones.length;
  for (const idea of trendFirst(ricoIdeas, regime)) {
    if (alreadyPlanned(ledger, idea)) {
      result.repeats++;
      continue;
    }
    const proposal: Proposal = {
      ...idea,
      id: `${idea.basedOn}:${idea.symbol}:${idea.recipeId}`,
      runId,
    };
    const ruling = rule(proposal, state, config, holdOf(proposal.recipeId));
    result.watchOnly ??= ruling.watchOnly;

    const benched = idea.recipeStatus === "champion" && isBenched(ledger, idea.recipeId);
    if (idea.recipeStatus !== "champion" || benched) {
      ledger.addProposal(proposal, ruling.shares, "shadow");
      ledger.addVerdict({
        proposalId: proposal.id,
        by: "desk",
        kind: "comment",
        reason: benched
          ? "champion benched by the self-review: graded in shadow, never alerted"
          : "challenger idea: graded in shadow, never alerted",
      });
      result.shadow++;
      continue;
    }
    const mood = regime ? regimeVeto(proposal.side, regime, state.longsToday ?? 0) : null;
    const link = linkedTo(
      proposal,
      open,
      linkBars,
      (s) => savedSector(ledger, s),
      config.risk.maxCorrelation,
    );
    // The mood gate: held back only where the lab proved this champion loses (lab/moodGate.ts), and only
    // an idea the desk would otherwise have alerted. One the Risk Desk, Hank or the linked-trade check
    // turns down is recorded as turned down, with their reasons, below; the gate takes no credit for it.
    const held = heldBack(ledger, config, idea.recipeId, todayMood);
    if (held && ruling.approved && !mood && !link) {
      ledger.addProposal(proposal, ruling.shares, "shadow");
      ledger.addVerdict({ proposalId: proposal.id, by: "desk", kind: "comment", reason: held });
      result.heldBack = [...(result.heldBack ?? []), { proposal, reason: held }];
      result.shadow++;
      continue;
    }
    const ctx: AlertContext = {
      ledger,
      config,
      adapter,
      now,
      state,
      regime,
      result,
      ...(opts.ai ? { ai: opts.ai } : {}),
    };
    const extra =
      !held && !ruling.approved && !mood && !link && budgetOnly(ruling)
        ? await highConvictionExtra(ctx, proposal, bars.get(proposal.symbol) ?? [])
        : null;
    if (extra) {
      const recipe = byId.get(proposal.recipeId);
      await issueAlert(ctx, proposal, extra.ruling, bars.get(proposal.symbol) ?? [], {
        recipeName: recipe?.name ?? proposal.recipeId,
        agents: "Rico",
        against: extra.against,
        extra: true,
        recipe,
      });
      state.alertsToday++;
      if (holdOf(proposal.recipeId) <= 1) state.openDayTrades?.add(proposal.id);
      open.push(proposal);
      continue;
    }
    if (!ruling.approved || mood || link) {
      ledger.addProposal(proposal, ruling.shares, "vetoed");
      if (ruling.vetoes.length)
        ledger.addVerdict({
          proposalId: proposal.id,
          by: "risk-desk",
          kind: "veto",
          reason: ruling.vetoes.join("; "),
        });
      if (mood) ledger.addVerdict({ proposalId: proposal.id, by: "hank", kind: "veto", reason: mood });
      if (link) ledger.addVerdict({ proposalId: proposal.id, by: "risk-desk", kind: "veto", reason: link });
      result.vetoed.push({
        proposal,
        reasons: [...ruling.vetoes, ...(mood ? [mood] : []), ...(link ? [link] : [])],
        flips: [
          ...flips(proposal, state, config, holdOf(proposal.recipeId), regime),
          ...(link ? [LINK_FLIP] : []),
        ],
      });
      continue;
    }

    const recipe = byId.get(proposal.recipeId);
    await issueAlert(
      { ledger, config, adapter, now, state, regime, result, ...(opts.ai ? { ai: opts.ai } : {}) },
      proposal,
      ruling,
      bars.get(proposal.symbol) ?? [],
      { recipeName: recipe?.name ?? proposal.recipeId, agents: "Rico", recipe },
    );
    state.alertsToday++;
    if (holdOf(proposal.recipeId) <= 1) state.openDayTrades?.add(proposal.id);
    open.push(proposal);
  }

  // Quinn, the quant desk: its picks for this session, after Rico's ideas have had the day's budget.
  if (config.quant?.enabled)
    result.quant = await quinnScan({
      ledger,
      config,
      adapter,
      now,
      state,
      regime,
      result,
      ...(opts.ai ? { ai: opts.ai } : {}),
      provider,
      bars,
      linkBars,
      open,
      runId,
      session,
      holdOf,
      scan: result,
    });

  // The council: the strategy lab's survivors vote in shadow on the same bars.
  result.council = councilScan({ ledger, config, bars, runId, session });

  // Moonshots: names Mo found on Reddit or in the short-interest file, if their price agrees.
  if (opts.moonshot && config.moonshot) {
    const recipe = opts.moonshot.recipe;
    const moonBars = new Map<string, Bar[]>();
    for (const symbol of opts.moonshot.symbols) {
      // With every liquid stock scanned, most of Mo's names are already loaded: reuse their bars. The
      // Risk Desk's one-alert-per-stock rule still keeps a name from alerting twice in a day.
      const scanned = bars.get(symbol);
      if (scanned) {
        moonBars.set(symbol, scanned);
        continue;
      }
      try {
        const series = completedBars(await provider.dailyBars(symbol), now);
        if (series.at(-1)?.date === session) moonBars.set(symbol, series);
      } catch (error) {
        if (!(error instanceof DataError)) throw error;
        dataErrors.push(`${symbol} (moonshot): ${error.message}`);
      }
    }
    const ideas = [...moonBars]
      .map(([symbol, series]) => runSetup(symbol, series, recipe))
      .filter((i): i is Idea => i !== null)
      .sort((a, b) => b.score - a.score || a.symbol.localeCompare(b.symbol));
    const notes = new Map(opts.moonshot.notes ?? []);
    for (const idea of ideas) {
      result.moonshotIdeas++;
      if (alreadyPlanned(ledger, idea)) {
        result.repeats++;
        continue;
      }
      const note = notes.get(idea.symbol);
      const proposal: Proposal = {
        ...idea,
        why: note ? `${note}; ${idea.why}` : idea.why,
        id: `${idea.basedOn}:${idea.symbol}:${idea.recipeId}`,
        runId,
      };
      const ruling = ruleMoonshot(proposal, state, config);
      const mood = regime ? regimeVeto(proposal.side, regime, state.longsToday ?? 0) : null;
      // A moonshot is a position too: not on top of an open trade it moves with.
      const link = linkedTo(
        proposal,
        open,
        new Map([...linkBars, ...moonBars]),
        (s) => savedSector(ledger, s),
        config.risk.maxCorrelation,
      );
      if (!ruling.approved || mood || link) {
        ledger.addProposal(proposal, ruling.shares, "vetoed");
        const reasons = [...ruling.vetoes, ...(mood ? [mood] : []), ...(link ? [link] : [])];
        ledger.addVerdict({
          proposalId: proposal.id,
          by: "risk-desk",
          kind: "veto",
          reason: reasons.join("; "),
        });
        result.vetoed.push({
          proposal,
          reasons,
          flips: [...moonshotFlips(proposal, state, config, regime), ...(link ? [LINK_FLIP] : [])],
        });
        continue;
      }
      await issueAlert(
        { ledger, config, adapter, now, state, regime, result, ...(opts.ai ? { ai: opts.ai } : {}) },
        proposal,
        ruling,
        moonBars.get(proposal.symbol) ?? [],
        { recipeName: "moonshot", agents: "Mo", bucket: "moonshot", recipe },
      );
      state.moonshotsToday = (state.moonshotsToday ?? 0) + 1;
      open.push(proposal);
    }
  }
  const quantShadow = result.quant?.shadow ?? 0;
  ledger.finishRun(
    runId,
    result.alerts.length + result.vetoed.length + result.shadow + quantShadow === 0
      ? "ran: no ideas today"
      : `${result.alerts.length} alerts, ${result.vetoed.length} vetoed, ${result.shadow} shadow${quantShadow ? `, ${quantShadow} quant in shadow` : ""}`,
  );

  result.alertFile = writeAlertFile(opts.alertsDir, session, ledger.alertsFor(session), result);
  return result;
}

/** What the morning scan did with Quinn's picks file. */
export interface QuantRun {
  /** One line for the run log: what was read, or why the picks were skipped. */
  note: string;
  version: number | null;
  status: string | null;
  /** Picks recorded and graded in shadow, never alerted. */
  shadow: number;
  alerts: number;
  vetoed: number;
  /** Picks already logged by an earlier scan of the same session. */
  repeats: number;
}

/**
 * Quinn's picks for the session after `session` (agents/quinn.ts). A missing, unreadable or stale picks
 * file is a line in the run log, never a failed scan. With `quant.alerts` false (the default), or while
 * the formula is not proven, every pick is recorded and graded in shadow, as challengers' ideas are:
 * never alerted, never ticketed. Otherwise a pick goes through the Risk Desk (the shorts switch, the
 * quant hold against the overnight limit, every other rule), Hank's market mood and the linked-trade
 * check, and an approved one takes the same alert path as Rico's ideas.
 */
async function quinnScan(
  ctx: AlertContext & {
    provider: DailyBarsProvider;
    bars: ReadonlyMap<string, readonly Bar[]>;
    linkBars: ReadonlyMap<string, readonly Bar[]>;
    open: Position[];
    runId: string;
    session: string;
    holdOf: (recipeId: string) => number;
    scan: ScanResult;
  },
): Promise<QuantRun> {
  const { ledger, config, now, state, regime, provider, bars, linkBars, open, runId, session, holdOf } = ctx;
  const q = config.quant;
  const paths = quantPaths(config);
  const run: QuantRun = {
    note: "",
    version: null,
    status: null,
    shadow: 0,
    alerts: 0,
    vetoed: 0,
    repeats: 0,
  };
  if (!q || !paths) return { ...run, note: "the quant desk is off" };
  const read = readQuantPicks(paths.picks);
  if (!read.file) return { ...run, note: `${read.note}; carrying on without them` };
  const file = read.file;
  run.version = file.version;
  run.status = file.status;
  // The champion's honest numbers for the app feed, whatever session the picks are for.
  ledger.setState(QUANT_SUMMARY_KEY, JSON.stringify(quantSummary(file)));
  if (file.session !== session)
    return {
      ...run,
      note: `the quant picks are for the session after ${file.session}, but this scan plans the session after ${session}: stale, skipped`,
    };
  const alerting = q.alerts && QUANT_ALERT_STATUSES.has(file.status);
  const shadowWhy = !q.alerts
    ? "quant.alerts is off"
    : `the formula's status is ${file.status}: only a proven one may alert`;
  const recipeId = quantRecipeId(file.version);
  const errors = ctx.scan.dataErrors;
  for (const pick of file.picks.slice(0, q.maxPerDay)) {
    if (alreadyPlanned(ledger, { recipeId, symbol: pick.symbol, basedOn: session })) {
      run.repeats++;
      continue;
    }
    let series: readonly Bar[] | null = bars.get(pick.symbol) ?? null;
    if (!series) {
      try {
        const loaded = completedBars(await provider.dailyBars(pick.symbol), now);
        if (loaded.at(-1)?.date === session) series = loaded;
        else errors.push(`${pick.symbol} (quant): no bar for ${session}`);
      } catch (error) {
        if (!(error instanceof DataError)) throw error;
        errors.push(`${pick.symbol} (quant): ${error.message}`);
      }
    }
    const proposal = quantProposal(file, pick, runId, series);
    const ruling = rule(proposal, state, config, holdOf(proposal.recipeId));
    if (!alerting) {
      const noShorts = proposal.side === "short" ? shortsOff(config) : null;
      ledger.addProposal(proposal, ruling.shares, "shadow");
      ledger.addVerdict({
        proposalId: proposal.id,
        by: "desk",
        kind: "comment",
        reason: `quant pick (${shadowWhy}${noShorts ? `; ${noShorts}` : ""}): graded in shadow, never alerted`,
      });
      run.shadow++;
      continue;
    }
    const mood = regime ? regimeVeto(proposal.side, regime, state.longsToday ?? 0) : null;
    const link = linkedTo(
      proposal,
      open,
      series ? new Map([...linkBars, [proposal.symbol, series]]) : linkBars,
      (s) => savedSector(ledger, s),
      config.risk.maxCorrelation,
    );
    if (!ruling.approved || mood || link) {
      ledger.addProposal(proposal, ruling.shares, "vetoed");
      if (ruling.vetoes.length)
        ledger.addVerdict({
          proposalId: proposal.id,
          by: "risk-desk",
          kind: "veto",
          reason: ruling.vetoes.join("; "),
        });
      if (mood) ledger.addVerdict({ proposalId: proposal.id, by: "hank", kind: "veto", reason: mood });
      if (link) ledger.addVerdict({ proposalId: proposal.id, by: "risk-desk", kind: "veto", reason: link });
      ctx.scan.vetoed.push({
        proposal,
        reasons: [...ruling.vetoes, ...(mood ? [mood] : []), ...(link ? [link] : [])],
        flips: flips(proposal, state, config, holdOf(proposal.recipeId), regime),
      });
      run.vetoed++;
      continue;
    }
    await issueAlert(ctx, proposal, ruling, series ?? [], {
      recipeName: `quant v${file.version}`,
      agents: "Quinn",
    });
    state.alertsToday++;
    open.push(proposal);
    run.alerts++;
  }
  const parts = [
    run.shadow ? `${run.shadow} logged in shadow (${shadowWhy})` : "",
    run.alerts ? `${run.alerts} alerted` : "",
    run.vetoed ? `${run.vetoed} turned down` : "",
    run.repeats ? `${run.repeats} already logged` : "",
  ].filter(Boolean);
  run.note = `quant v${file.version} (${file.status}): ${file.picks.length} picks for the session after ${session}${parts.length ? `; ${parts.join(", ")}` : ""}`;
  return run;
}

export interface AlertContext {
  ledger: Ledger;
  config: DeskConfig;
  adapter: ExecutionAdapter;
  now: Date;
  state: DeskState;
  regime: Regime | null;
  result: { alerts: Alert[]; tickets: OrderTicket[]; cases: (CaseAgainst | null)[] };
  ai?: Pick<IvanOptions, "apiKey" | "create" | "budget">;
}

/**
 * Turns an approved idea into an alert: the paper ticket, Ivan's case against when he is on, the phone
 * text, and the ledger records. Shared by the morning scan, its moonshots and the intraday scan.
 */
export async function issueAlert(
  ctx: AlertContext,
  proposal: Proposal,
  ruling: RiskRuling,
  bars: readonly Bar[],
  how: {
    recipeName: string;
    agents: string;
    bucket?: Bucket;
    spottedAt?: string;
    preMarket?: boolean;
    /** Ivan's verdict, when the caller already asked him (the high-conviction check does). */
    against?: CaseAgainst | null;
    /** One alert over the daily budget, for a setup that cleared the high-conviction bar. */
    extra?: boolean;
    /** The recipe the idea came from: its bars and genes are kept so it can be replayed (desk replay). */
    recipe?: Recipe | undefined;
  },
): Promise<Alert> {
  const { ledger, config, adapter, now, state, regime, result } = ctx;
  if (how.recipe && bars.length) ledger.saveSnapshot(proposal.id, how.recipe, bars);
  const ticket = buildTicket(proposal, ruling.shares, config, now.toISOString());
  const against =
    how.against !== undefined
      ? how.against
      : config.caseAgainst && ctx.ai
        ? await caseAgainst(proposal, bars, regime ? regimeLine(regime) : null, {
            ...ctx.ai,
            model: config.caseAgainst.model,
          })
        : null;
  const text = formatAlert(
    proposal,
    ruling,
    config,
    state.equity,
    recipeRecord(ledger, proposal.recipeId),
    how.agents,
    ticket,
    {
      ...(regime ? { market: regimeLine(regime) } : {}),
      ...(against ? { caseAgainst: caseLine(against) } : {}),
      ...(how.bucket ? { bucket: how.bucket } : {}),
      ...(how.spottedAt ? { spottedAt: how.spottedAt } : {}),
      ...(how.preMarket ? { preMarket: true } : {}),
    },
  );
  const alert: Alert = {
    id: `alert:${proposal.id}`,
    proposalId: proposal.id,
    shares: ticket.quantity,
    riskDollars: ticket.riskDollars,
    outBy: config.outBy,
    text: withLine(
      withLine(
        withOptionsIdea(
          how.extra
            ? `HIGH-CONVICTION EXTRA (over the daily budget of ${config.risk.maxAlertsPerDay}): ${HIGH_CONVICTION_BAR}\n${text}`
            : text,
          optionsIdea(proposal, regime),
        ),
        rangeLine(proposal, bars),
      ),
      proposal.side === "long" ? settledCashLine(ticket.quantity, proposal.entryHigh) : null,
    ),
    createdAt: now.toISOString(),
  };
  ledger.addProposal(proposal, ruling.shares, "alerted");
  if (proposal.side === "long") state.longsToday = (state.longsToday ?? 0) + 1;
  ledger.addVerdict({
    proposalId: proposal.id,
    by: "risk-desk",
    kind: "approve",
    reason: `${ruling.shares} shares, $${ruling.riskDollars.toFixed(2)} at risk (${how.recipeName})`,
  });
  if (against)
    ledger.addVerdict({
      proposalId: proposal.id,
      by: "ivan",
      kind: "comment",
      reason: `${against.verdict}: ${against.case}`,
    });
  ledger.addAlert(alert);
  if (how.extra) {
    ledger.setState(extraKey(proposal.basedOn), proposal.id);
    ledger.addVerdict({
      proposalId: proposal.id,
      by: "risk-desk",
      kind: "comment",
      reason: `high-conviction extra over the daily budget: ${HIGH_CONVICTION_BAR}`,
    });
  }
  await fileTicket(ledger, adapter, ticket);
  result.alerts.push(alert);
  result.tickets.push(ticket);
  result.cases.push(against);
  (state.symbolsToday as Set<string>).add(proposal.symbol);
  // The cash this position ties up: later ideas today get only what's left.
  const far = proposal.side === "long" ? proposal.entryHigh : proposal.entryLow;
  state.capitalInUse = (state.capitalInUse ?? 0) + alert.shares * far;
  return alert;
}

/** The bar a setup must clear to go out after the day's budget is spent, in words for the alert. */
export const HIGH_CONVICTION_BAR = `its champion recipe has at least ${MIN_GRADED} graded alerts averaging +0.3R or better (grade A, worst case), target 1 is at least 3x the risk, the market mood agrees, every other Risk Desk rule passes, and Ivan's case against finds nothing (verdict ok)`;

/** Ivan is asked about at most this many over-budget ideas a session when looking for the extra. */
export const EXTRA_TRIES = 3;

/** One extra per session, the same key for the morning scan and the intraday scan. */
const extraKey = (session: string) => `extra:${session}`;

/** Whether the daily alert budget is the only thing the Risk Desk said no for. */
export function budgetOnly(ruling: RiskRuling): boolean {
  return (
    ruling.watchOnly?.startsWith("the daily budget") === true &&
    ruling.vetoes.every((v) => v.startsWith("watch-only: the daily budget"))
  );
}

/**
 * One alert a New York day may go past the daily budget, for a setup the desk has real reason to trust:
 * see HIGH_CONVICTION_BAR. The bar uses forward results only (never a backtest or the AI's opinion of
 * itself), so it can't be met until a champion has 20 graded alerts. Returns the ruling to alert with
 * and Ivan's verdict, or null.
 */
export async function highConvictionExtra(
  ctx: AlertContext,
  proposal: Proposal,
  bars: readonly Bar[],
): Promise<{ ruling: RiskRuling; against: CaseAgainst } | null> {
  const { ledger, config, state, regime } = ctx;
  if (ledger.getState(extraKey(proposal.basedOn))) return null;
  const record = recipeRecord(ledger, proposal.recipeId);
  if (record.graded < MIN_GRADED || record.grade !== "A") return null;
  const far = proposal.side === "long" ? proposal.entryHigh : proposal.entryLow;
  const risk = Math.abs(far - proposal.stop);
  const reward = Math.abs(proposal.target1 - far);
  if (!(risk > 0) || reward < 3 * risk) return null;
  if (regime && regimeVeto(proposal.side, regime, state.longsToday ?? 0)) return null;
  const ruling = rule(proposal, { ...state, alertsToday: 0 }, config);
  if (!ruling.approved) return null;
  if (!config.caseAgainst || !ctx.ai) return null;
  // Each try is a paid AI call: at most a few a session, however many ideas clear the bar above.
  const triesKey = `extra-tries:${proposal.basedOn}`;
  const tries = Number(ledger.getState(triesKey) ?? 0);
  if (tries >= EXTRA_TRIES) return null;
  ledger.setState(triesKey, String(tries + 1));
  const against = await caseAgainst(proposal, bars, regime ? regimeLine(regime) : null, {
    ...ctx.ai,
    model: config.caseAgainst.model,
  });
  return against?.verdict === "ok" ? { ruling, against } : null;
}

/** One fetch per symbol and date range per run, shared by grading, the paper engine and the scan. */
export function memoProvider(inner: DailyBarsProvider): DailyBarsProvider {
  const seen = new Map<string, Promise<Bar[]>>();
  return {
    name: inner.name,
    dailyBars(symbol, start, end) {
      const key = `${symbol}|${start ?? ""}|${end ?? ""}`;
      let bars = seen.get(key);
      if (!bars) {
        bars = inner.dailyBars(symbol, start, end);
        seen.set(key, bars);
      }
      return bars;
    },
  };
}

/** Today's alerts as a Markdown file: the morning's record, and what a phone message will carry. */
function writeAlertFile(dir: string, session: string, alerts: readonly Alert[], result: ScanResult): string {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${session}.md`);
  const lines = [`# Alerts for the session after ${dayLabel(session)} (${session})`, ""];
  if (alerts.length === 0) lines.push("No alerts.", "");
  for (const a of alerts) lines.push("```text", a.text, "```", "");
  if (result.vetoed.length) {
    lines.push("## Turned down by the Risk Desk", "");
    for (const v of result.vetoed)
      lines.push(
        `- ${v.proposal.symbol} ${v.proposal.side}: ${v.reasons.join("; ")}`,
        ...(v.flips ?? []).map((f) => `  - would flip it: ${f}`),
      );
    lines.push("");
  }
  if (result.heldBack?.length) {
    lines.push("## Held back by the mood gate (graded in shadow)", "");
    for (const h of result.heldBack) lines.push(`- ${h.proposal.symbol} ${h.proposal.side}: ${h.reason}`);
    lines.push("");
  }
  writeFileSync(path, lines.join("\n"));
  return path;
}

/** The options idea, when there is one, as its own line at the end of the alert. */
function withOptionsIdea(text: string, idea: string | null): string {
  return idea ? `${text}\n${idea}` : text;
}

/** Another line at the end of the alert, when there is one. */
const withLine = (text: string, line: string | null) => (line ? `${text}\n${line}` : text);
