import type { GradedRow, Ledger } from "../core/db.ts";
import type { Bar, DeskConfig, Proposal, Recipe } from "../core/types.ts";
import type { Idea } from "../engine/levels.ts";
import { runSetup } from "../engine/setups.ts";
import { type PastTrade, protectionsOn } from "../risk/protections.ts";
import { type DeskState, rule, withoutShortsSwitch } from "../risk/riskDesk.ts";
import {
  type Candidate,
  LAB,
  type LabReport,
  MARKET_LABEL,
  type Market,
  type RegimeName,
  regimeMap,
} from "./lab.ts";
import { drawdownR, summarize } from "./stats.ts";

/**
 * The council: the lab's best survivors (at most 10), one agent per rule, paper trading live in shadow.
 * Each morning every member reads the same bars. A member votes only in market conditions where its
 * rule made money in the lab; it votes for a stock when its rule fires, and against when its rule fires
 * the other way. A council trade needs a plain majority of the members with a view, and at least two:
 * no debate rounds, no AI. Code sets the entry, stop and target (the lead member's levels) and the size
 * (the Risk Desk's fixed rules, never anyone's confidence), and the protections apply (a cooldown after
 * a stop, a pause after a losing streak).
 *
 * Everything is shadow: logged and graded like any idea, never sent as an alert, never ordered. Each
 * member also keeps its own record trading alone, so the council is always shown beside its best single
 * member and beside plain SPY. Weekly, a member that falls LAB.killDrawdownR below its best, or loses
 * over 20 graded ideas, is benched and the next survivor takes its seat.
 */

export interface Member {
  recipe: Recipe;
  market: Market;
  regimes: RegimeName[];
  /** Its lab record: out-of-sample trades and average, for ranking the lead on a shared pick. */
  labTrades: number;
  labAvgR: number | null;
  joined: string;
}

export interface CouncilChange {
  at: string;
  recipeId: string;
  name: string;
  action: "joined" | "left" | "benched";
  reason: string;
}

export interface Council {
  formed: string;
  members: Member[];
  /** Survivors waiting for a seat, best first. */
  reserves: Member[];
  changes: CouncilChange[];
}

const KEY = "council:state";
export const COUNCIL_PREFIX = "council-h";

export function loadCouncil(ledger: Ledger): Council | null {
  try {
    const raw = ledger.getState(KEY);
    return raw ? (JSON.parse(raw) as Council) : null;
  } catch {
    return null;
  }
}

function saveCouncil(ledger: Ledger, c: Council): void {
  ledger.setState(KEY, JSON.stringify(c));
}

/** The members' recipes, so the review knows each one's hold. */
export function councilRecipes(ledger: Ledger): Recipe[] {
  return loadCouncil(ledger)?.members.map((m) => m.recipe) ?? [];
}

const asMember = (c: Candidate, joined: string): Member => ({
  recipe: c.recipe,
  market: c.market,
  regimes: c.regimes,
  labTrades: c.oos.trades,
  labAvgR: c.oos.avgR,
  joined,
});

/**
 * Seats the lab's survivors: the best LAB.councilSize. A sitting member that survived again keeps its
 * seat and its record; one that did not survive the retest leaves.
 */
export function formCouncil(ledger: Ledger, report: LabReport, now = new Date()): CouncilChange[] {
  const at = now.toISOString();
  const old = loadCouncil(ledger);
  const survivors = report.survivors.map((c) => asMember(c, at.slice(0, 10)));
  const ids = new Set(survivors.map((m) => m.recipe.id));
  const changes: CouncilChange[] = [];
  const members: Member[] = [];
  for (const m of old?.members ?? []) {
    if (ids.has(m.recipe.id))
      members.push({ ...m, ...survivors.find((s) => s.recipe.id === m.recipe.id), joined: m.joined });
    else
      changes.push({
        at,
        recipeId: m.recipe.id,
        name: m.recipe.name,
        action: "left",
        reason: "did not survive the lab's retest",
      });
  }
  for (const m of survivors) {
    if (members.length >= LAB.councilSize) break;
    if (members.some((x) => x.recipe.id === m.recipe.id)) continue;
    members.push(m);
    changes.push({
      at,
      recipeId: m.recipe.id,
      name: m.recipe.name,
      action: "joined",
      reason: `survived the lab on ${MARKET_LABEL[m.market]}: ${m.labTrades} out-of-sample trades at ${fmtR(m.labAvgR)} a trade`,
    });
  }
  const seated = new Set(members.map((m) => m.recipe.id));
  saveCouncil(ledger, {
    formed: old?.formed ?? at,
    members,
    reserves: survivors.filter((m) => !seated.has(m.recipe.id)),
    changes: [...(old?.changes ?? []), ...changes],
  });
  return changes;
}

export interface Pick {
  symbol: string;
  side: "long" | "short";
  idea: Idea;
  lead: Member;
  yes: Member[];
  no: Member[];
}

/** Which members may vote on a stock at this price: large-cap rules above $20, small-cap rules $5 to $20. */
function votesOn(m: Member, symbol: string, last: Bar | undefined): boolean {
  if (m.market === "crypto") return symbol.includes("/");
  if (symbol.includes("/") || !last) return false;
  return m.market === "small" ? last.close >= 5 && last.close <= 20 : last.close > 20;
}

/**
 * The vote, pure: every member that may vote today reads every stock. A pick needs at least two members
 * for it and more for it than against it.
 */
export function councilVote(
  members: readonly Member[],
  bars: ReadonlyMap<string, readonly Bar[]>,
  regime: RegimeName | null,
): { picks: Pick[]; ideas: { member: Member; idea: Idea }[]; voting: Member[] } {
  const voting = members.filter((m) => regime !== null && m.regimes.includes(regime));
  const ideas: { member: Member; idea: Idea }[] = [];
  const bySymbol = new Map<string, { member: Member; idea: Idea }[]>();
  for (const member of voting) {
    for (const [symbol, series] of bars) {
      if (!votesOn(member, symbol, series.at(-1))) continue;
      const idea = runSetup(symbol, series, member.recipe);
      if (!idea) continue;
      ideas.push({ member, idea });
      bySymbol.set(symbol, [...(bySymbol.get(symbol) ?? []), { member, idea }]);
    }
  }
  const picks: Pick[] = [];
  for (const [symbol, list] of bySymbol) {
    for (const side of ["long", "short"] as const) {
      const yes = list.filter((x) => x.idea.side === side);
      const no = list.filter((x) => x.idea.side !== side);
      if (yes.length < 2 || yes.length <= no.length) continue;
      const lead = [...yes].sort(
        (a, b) => (b.member.labAvgR ?? 0) - (a.member.labAvgR ?? 0),
      )[0] as (typeof yes)[number];
      picks.push({
        symbol,
        side,
        idea: lead.idea,
        lead: lead.member,
        yes: yes.map((x) => x.member),
        no: no.map((x) => x.member),
      });
    }
  }
  picks.sort(
    (a, b) => b.yes.length - a.yes.length || b.idea.score - a.idea.score || a.symbol.localeCompare(b.symbol),
  );
  return { picks, ideas, voting };
}

/** The pair whose trend sets the crypto members' market condition, as in the lab (lab/labData.ts). */
export const CRYPTO_REGIME_SYMBOL = "BTC/USD";

/** Today's market condition from SPY's bars (BTC's for crypto), as the lab classifies it. */
export function regimeToday(spy: readonly Bar[] | undefined): RegimeName | null {
  if (!spy || spy.length < 200) return null;
  return regimeMap(spy).get((spy.at(-1) as Bar).date) ?? null;
}

const isCouncil = (recipeId: string) => recipeId.startsWith(COUNCIL_PREFIX);

/** The council's own graded trades. */
export function councilGraded(ledger: Ledger): GradedRow[] {
  return ledger.graded().filter((g) => isCouncil(g.proposal.recipeId));
}

export interface CouncilRun {
  voting: number;
  members: number;
  memberIdeas: number;
  picks: Pick[];
  logged: number;
  held: string | null;
}

/**
 * The morning council, in shadow: logs each voting member's own idea (its solo record) and the council's
 * picks, sized by the Risk Desk's fixed rules with the council's own cooldown and losing-streak pause.
 */
export function councilScan(opts: {
  ledger: Ledger;
  config: DeskConfig;
  bars: ReadonlyMap<string, readonly Bar[]>;
  runId: string;
  session: string;
  /** "crypto": the crypto members vote on the pairs, in the market condition read from BTC (as the lab does). */
  market?: "stocks" | "crypto";
}): CouncilRun | null {
  const { ledger, config, bars, runId, session } = opts;
  const crypto = opts.market === "crypto";
  const council = loadCouncil(ledger);
  const members = (council?.members ?? []).filter((m) => (m.market === "crypto") === crypto);
  if (members.length === 0) return null;
  const regime = regimeToday(bars.get(crypto ? CRYPTO_REGIME_SYMBOL : (config.regime?.symbol ?? "SPY")));
  const { picks, ideas, voting } = councilVote(members, bars, regime);
  const run: CouncilRun = {
    voting: voting.length,
    members: members.length,
    memberIdeas: 0,
    picks,
    logged: 0,
    held: null,
  };

  for (const { idea } of ideas) {
    if (ledger.hasProposal(idea.recipeId, idea.symbol, idea.basedOn)) continue;
    const p: Proposal = { ...idea, id: `${idea.basedOn}:${idea.symbol}:${idea.recipeId}`, runId };
    ledger.addProposal(p, 0, "shadow");
    ledger.addVerdict({
      proposalId: p.id,
      by: "council",
      kind: "comment",
      reason: "council member trading alone: graded in shadow",
    });
    run.memberIdeas++;
  }

  const past: PastTrade[] = councilGraded(ledger).map((g) => ({
    symbol: g.proposal.symbol,
    tradeDate: g.worst.tradeDate,
    status: g.worst.status,
    pnl: g.worst.pnl,
    filled: g.worst.fill !== null,
  }));
  const guard = protectionsOn(past, session, config.protections);
  if (guard.pause) {
    run.held = guard.pause;
    return run;
  }
  const state: DeskState = {
    equity: config.account.size,
    peakEquity: config.account.size,
    pnlToday: 0,
    pnlThisWeek: 0,
    lossesToday: 0,
    alertsToday: 0,
    openTrades: 0,
    symbolsToday: new Set(),
    stoppedToday: new Set(),
    killSwitch: false,
    halted: false,
    coolingOff: guard.coolingOff,
  };
  for (const pick of picks) {
    if (state.alertsToday >= config.risk.maxAlertsPerDay) break;
    const hold = pick.lead.recipe.genes.holdDays ?? 1;
    const recipeId = `${COUNCIL_PREFIX}${hold}`;
    if (ledger.hasProposal(recipeId, pick.symbol, pick.idea.basedOn)) continue;
    const p: Proposal = {
      ...pick.idea,
      recipeId,
      agent: "council",
      id: `${pick.idea.basedOn}:${pick.symbol}:${recipeId}`,
      runId,
      why: `council ${pick.yes.length} for, ${pick.no.length} against (${pick.yes.map((m) => m.recipe.name).join(", ")}); levels from ${pick.lead.recipe.name}: ${pick.idea.why}`,
    };
    // Council picks are shadow only: the live shorts switch doesn't apply, so short picks are graded too.
    const ruling = rule(p, state, withoutShortsSwitch(config));
    if (!ruling.approved) continue;
    ledger.addProposal(p, ruling.shares, "shadow");
    ledger.addVerdict({
      proposalId: p.id,
      by: "council",
      kind: "comment",
      reason: `council pick by majority vote (${pick.yes.length} of ${pick.yes.length + pick.no.length} with a view): graded in shadow, never alerted`,
    });
    const series = bars.get(pick.symbol);
    if (series) ledger.saveSnapshot(p.id, pick.lead.recipe, series);
    (state.symbolsToday as Set<string>).add(pick.symbol);
    state.alertsToday++;
    run.logged++;
  }
  return run;
}

const filledRs = (rows: readonly GradedRow[]) =>
  rows
    .filter((g) => g.worst.fill !== null)
    .sort((a, b) => a.worst.tradeDate.localeCompare(b.worst.tradeDate))
    .map((g) => g.worst.r);

/**
 * The weekly check: a member LAB.killDrawdownR below its best live, or losing over 20 or more graded
 * ideas, is benched; the best reserve takes its seat.
 */
export function councilWeekly(ledger: Ledger, now = new Date()): CouncilChange[] {
  const council = loadCouncil(ledger);
  if (!council) return [];
  const at = now.toISOString();
  const changes: CouncilChange[] = [];
  const keep: Member[] = [];
  for (const m of council.members) {
    const rs = filledRs(ledger.graded({ recipeId: m.recipe.id }));
    const dd = drawdownR(rs);
    const avg = rs.length ? rs.reduce((a, b) => a + b, 0) / rs.length : null;
    const why =
      dd >= LAB.killDrawdownR
        ? `fell ${dd.toFixed(1)}R below its best live (the limit is ${LAB.killDrawdownR}R)`
        : rs.length >= 20 && (avg ?? 0) < 0
          ? `lost ${fmtR(avg)} a trade over ${rs.length} live paper ideas`
          : null;
    if (why) changes.push({ at, recipeId: m.recipe.id, name: m.recipe.name, action: "benched", reason: why });
    else keep.push(m);
  }
  const reserves = [...council.reserves];
  while (keep.length < LAB.councilSize && reserves.length) {
    const next = reserves.shift() as Member;
    keep.push({ ...next, joined: at.slice(0, 10) });
    changes.push({
      at,
      recipeId: next.recipe.id,
      name: next.recipe.name,
      action: "joined",
      reason: "took a benched member's seat",
    });
  }
  saveCouncil(ledger, { ...council, members: keep, reserves, changes: [...council.changes, ...changes] });
  return changes;
}

export interface CouncilBoard {
  formed: string;
  council: { graded: number; avgR: number | null; totalR: number; pnl: number };
  members: {
    name: string;
    market: Market;
    graded: number;
    avgR: number | null;
    totalR: number;
    drawdownR: number;
  }[];
  /** The best member trading alone, by total R. */
  bestSingle: string | null;
  /** SPY's change since the council was formed, in percent. */
  spyPct: number | null;
  /** The council's paper P&L as a percent of the account, for the same span. */
  councilPct: number;
}

export function councilBoard(
  ledger: Ledger,
  config: DeskConfig,
  spy: readonly Bar[] | null,
): CouncilBoard | null {
  const council = loadCouncil(ledger);
  if (!council) return null;
  const mine = councilGraded(ledger);
  const s = summarize(mine.map((g) => g.worst));
  const members = council.members.map((m) => {
    const rows = ledger.graded({ recipeId: m.recipe.id });
    const rs = filledRs(rows);
    return {
      name: m.recipe.name,
      market: m.market,
      graded: rs.length,
      avgR: rs.length ? rs.reduce((a, b) => a + b, 0) / rs.length : null,
      totalR: Math.round(rs.reduce((a, b) => a + b, 0) * 100) / 100,
      drawdownR: drawdownR(rs),
    };
  });
  const best = [...members].filter((m) => m.graded > 0).sort((a, b) => b.totalR - a.totalR)[0];
  const start = council.formed.slice(0, 10);
  const from = spy?.find((b) => b.date >= start);
  const last = spy?.at(-1);
  return {
    formed: council.formed,
    council: { graded: s.filled, avgR: s.avgR, totalR: Math.round(s.totalR * 100) / 100, pnl: s.pnl },
    members,
    bestSingle: best?.name ?? null,
    spyPct:
      from && last && last.date > from.date ? Math.round((last.close / from.close - 1) * 10_000) / 100 : null,
    councilPct: Math.round((s.pnl / config.account.size) * 10_000) / 100,
  };
}

export function councilBoardText(b: CouncilBoard | null): string {
  if (!b) return "COUNCIL: not formed yet (the strategy lab seats it).";
  if (b.members.length === 0) return "COUNCIL: empty. Nothing has survived the strategy lab yet.";
  const lines = [
    `COUNCIL (paper, shadow, since ${b.formed.slice(0, 10)}): ${b.council.graded} graded trades, ${fmtR(b.council.avgR)} a trade, ${b.councilPct >= 0 ? "+" : ""}${b.councilPct}% of the account; SPY ${b.spyPct === null ? "n/a" : `${b.spyPct >= 0 ? "+" : ""}${b.spyPct}%`} over the same days; best single member: ${b.bestSingle ?? "none graded yet"}.`,
  ];
  for (const m of b.members)
    lines.push(
      `- ${m.name} (${MARKET_LABEL[m.market]}): ${m.graded} graded alone, ${fmtR(m.avgR)} a trade, ${m.totalR}R total, ${m.drawdownR}R below its best`,
    );
  return lines.join("\n");
}

const fmtR = (r: number | null) => (r === null ? "n/a" : `${r >= 0 ? "+" : ""}${r.toFixed(2)}R`);
