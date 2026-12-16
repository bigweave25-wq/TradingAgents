import type { GradedRow, Ledger } from "../core/db.ts";
import type { Bar } from "../core/types.ts";

/**
 * Honest yardsticks for every graded idea. Studies of AI trading agents found most of their returns were
 * just the market, and their picks did no better than a random stock from the same sector. So each idea
 * is set beside, over the same days and on the same side:
 *
 * - a random stock from the same sector (SEC industry group), picked by a fixed draw from the idea's id;
 * - SPY, bought and held;
 * - a simple trend rule on the same stock: take the side only if the close agreed with its 50-day average.
 *
 * And for each agent, how much of its return is the market (beta) and what is left (alpha).
 */
export interface Benchmark {
  proposalId: string;
  agent: string;
  side: "long" | "short";
  from: string;
  to: string;
  /** The idea's own result, in percent of the fill price. */
  ideaPct: number;
  peer: { symbol: string; pct: number } | null;
  /** SPY bought and held over the same days. */
  spyPct: number | null;
  /** The trend rule on the same stock: the move when the trend agreed with the side, else 0. */
  trendPct: number | null;
  /** Set while the sector list is still incomplete: the peer is filled in on a later run. */
  peerPending?: boolean;
}

const KEY = (id: string) => `bench:${id}`;
const round = (x: number) => Math.round(x * 100) / 100;

/** A fixed pseudo-random pick: the same idea always draws the same peer. */
export function drawPeer(id: string, pool: readonly string[]): string | null {
  if (pool.length === 0) return null;
  let h = 2166136261;
  for (let i = 0; i < id.length; i++) h = Math.imul(h ^ id.charCodeAt(i), 16777619);
  return pool[(h >>> 0) % pool.length] ?? null;
}

/** Percent move on one side from the open of `from` to the close of `to`, or null without the bars. */
export function windowPct(
  bars: readonly Bar[],
  from: string,
  to: string,
  side: "long" | "short",
): number | null {
  const first = bars.find((b) => b.date >= from);
  const last = [...bars].reverse().find((b) => b.date <= to);
  if (!first || !last || first.date > last.date || !(first.open > 0)) return null;
  const move = (last.close / first.open - 1) * 100;
  return round(side === "long" ? move : -move);
}

/** The trend rule: the stock's move on the idea's side if its close agreed with its 50-day average. */
export function trendRulePct(
  bars: readonly Bar[],
  basedOn: string,
  from: string,
  to: string,
  side: "long" | "short",
): number | null {
  const upto = bars.filter((b) => b.date <= basedOn);
  if (upto.length < 50) return null;
  const avg = upto.slice(-50).reduce((s, b) => s + b.close, 0) / 50;
  const close = (upto.at(-1) as Bar).close;
  const agrees = side === "long" ? close > avg : close < avg;
  if (!agrees) return 0;
  return windowPct(bars, from, to, side);
}

/** The idea's own result in percent of its fill (before commissions), from its graded worst case. */
export function ideaPct(g: GradedRow): number | null {
  const { fill, exit } = g.worst;
  if (fill === null || exit === null || !(fill > 0)) return null;
  const move = (exit / fill - 1) * 100;
  return round(g.proposal.side === "long" ? move : -move);
}

/** The first trading day after `basedOn` in a series. */
const nextDay = (bars: readonly Bar[], basedOn: string) => bars.find((b) => b.date > basedOn)?.date ?? null;

/**
 * Benchmarks every graded, filled alert that has none yet. `barsFor` gives a symbol's daily bars (null
 * when it can't); `pool` gives the other stocks in a symbol's sector. Saved in the ledger. SPY and the
 * trend rule are saved at once; while the sector list is incomplete the peer waits for a later run.
 */
export async function benchmarkGraded(opts: {
  ledger: Ledger;
  spy: readonly Bar[] | null;
  barsFor: (symbol: string) => Promise<Bar[] | null>;
  /** null: the sector list isn't complete yet (lookup budget spent), so the peer is drawn on a later run. */
  pool: (symbol: string) => Promise<string[] | null>;
  limit?: number;
}): Promise<Benchmark[]> {
  const made: Benchmark[] = [];
  const saved = (id: string): Benchmark | null => {
    try {
      return JSON.parse(opts.ledger.getState(KEY(id)) ?? "null") as Benchmark | null;
    } catch {
      return null;
    }
  };
  const filled = opts.ledger.graded({ alertedOnly: true }).filter((g) => g.worst.fill !== null);
  // New ideas first, then those still owed a peer, so a slow sector list never holds up the rest.
  const todo = [
    ...filled.filter((g) => opts.ledger.getState(KEY(g.proposal.id)) === null),
    ...filled.filter((g) => saved(g.proposal.id)?.peerPending === true),
  ].slice(0, opts.limit ?? 60);
  const peerOf = async (p: GradedRow["proposal"], from: string, to: string) => {
    const pool = await opts.pool(p.symbol);
    if (pool === null) return { pending: true, peer: null };
    const peerSymbol = drawPeer(
      p.id,
      pool.filter((s) => s !== p.symbol),
    );
    const peerBars = peerSymbol ? await opts.barsFor(peerSymbol) : null;
    const peerPct = peerBars ? windowPct(peerBars, from, to, p.side) : null;
    return {
      pending: false,
      peer: peerSymbol && peerPct !== null ? { symbol: peerSymbol, pct: peerPct } : null,
    };
  };
  for (const g of todo) {
    const p = g.proposal;
    const prior = saved(p.id);
    if (prior?.peerPending) {
      const { pending, peer } = await peerOf(p, prior.from, prior.to);
      if (pending) continue;
      const { peerPending: _, ...rest } = prior;
      const b: Benchmark = { ...rest, peer };
      opts.ledger.setState(KEY(p.id), JSON.stringify(b));
      made.push(b);
      continue;
    }
    const own = await opts.barsFor(p.symbol);
    const pct = ideaPct(g);
    if (!own || pct === null) continue;
    const from = nextDay(own, p.basedOn);
    if (!from) continue;
    const to = g.worst.tradeDate;
    const { pending, peer } = await peerOf(p, from, to);
    const b: Benchmark = {
      proposalId: p.id,
      agent: p.agent,
      side: p.side,
      from,
      to,
      ideaPct: pct,
      peer,
      spyPct: opts.spy ? windowPct(opts.spy, from, to, "long") : null,
      trendPct: trendRulePct(own, p.basedOn, from, to, p.side),
      ...(pending ? { peerPending: true } : {}),
    };
    opts.ledger.setState(KEY(p.id), JSON.stringify(b));
    made.push(b);
  }
  return made;
}

/** Every saved benchmark. */
export function benchmarks(ledger: Ledger): Benchmark[] {
  const out: Benchmark[] = [];
  for (const g of ledger.graded({ alertedOnly: true })) {
    const raw = ledger.getState(KEY(g.proposal.id));
    if (!raw) continue;
    try {
      out.push(JSON.parse(raw) as Benchmark);
    } catch {
      // A damaged entry is skipped; the next run doesn't redo it, so it stays out.
    }
  }
  return out;
}

export interface BetaSplit {
  agent: string;
  n: number;
  avgPct: number;
  /** How much the idea's result moved with SPY's over the same days. */
  beta: number | null;
  /** The part of the average the market explains (beta times SPY's average), and what is left. */
  marketPct: number | null;
  alphaPct: number | null;
}

const mean = (xs: readonly number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;

/** Per agent: its average result split into the market's part and what is left. Needs 10+ ideas. */
export function betaSplit(rows: readonly Benchmark[], minN = 10): BetaSplit[] {
  const byAgent = new Map<string, Benchmark[]>();
  for (const r of rows) byAgent.set(r.agent, [...(byAgent.get(r.agent) ?? []), r]);
  const out: BetaSplit[] = [];
  for (const [agent, list] of byAgent) {
    const pairs = list.filter((r) => r.spyPct !== null) as (Benchmark & { spyPct: number })[];
    const avgPct = round(mean(list.map((r) => r.ideaPct)));
    if (pairs.length < minN) {
      out.push({ agent, n: list.length, avgPct, beta: null, marketPct: null, alphaPct: null });
      continue;
    }
    const xs = pairs.map((r) => r.spyPct);
    const ys = pairs.map((r) => r.ideaPct);
    const mx = mean(xs);
    const my = mean(ys);
    const vx = xs.reduce((s, x) => s + (x - mx) ** 2, 0);
    const beta = vx > 0 ? xs.reduce((s, x, i) => s + (x - mx) * ((ys[i] as number) - my), 0) / vx : 0;
    out.push({
      agent,
      n: list.length,
      avgPct,
      beta: round(beta),
      marketPct: round(beta * mx),
      alphaPct: round(my - beta * mx),
    });
  }
  return out.sort((a, b) => b.n - a.n);
}

export interface BenchSummary {
  n: number;
  ideaPct: number | null;
  peerPct: number | null;
  /** Share of ideas that beat their random same-sector peer. */
  beatPeer: number | null;
  spyPct: number | null;
  trendPct: number | null;
}

export function benchSummary(rows: readonly Benchmark[]): BenchSummary {
  const avg = (xs: number[]) => (xs.length ? round(mean(xs)) : null);
  const withPeer = rows.filter((r) => r.peer);
  return {
    n: rows.length,
    ideaPct: avg(rows.map((r) => r.ideaPct)),
    peerPct: avg(withPeer.map((r) => r.peer?.pct as number)),
    beatPeer: withPeer.length
      ? round(withPeer.filter((r) => r.ideaPct > (r.peer?.pct as number)).length / withPeer.length)
      : null,
    spyPct: avg(rows.flatMap((r) => (r.spyPct === null ? [] : [r.spyPct]))),
    trendPct: avg(rows.flatMap((r) => (r.trendPct === null ? [] : [r.trendPct]))),
  };
}

const pct = (x: number | null) => (x === null ? "n/a" : `${x >= 0 ? "+" : ""}${x.toFixed(2)}%`);

/** The weekly yardstick note. */
export function benchText(rows: readonly Benchmark[]): string {
  const s = benchSummary(rows);
  if (s.n === 0) return "YARDSTICKS: no graded alerts benchmarked yet.";
  const lines = [
    `YARDSTICKS (${s.n} graded alerts, same days, same side):`,
    `- The desk's ideas: ${pct(s.ideaPct)} a trade`,
    `- A random stock from the same sector: ${pct(s.peerPct)}${s.beatPeer === null ? "" : ` (the desk beat it ${Math.round(s.beatPeer * 100)}% of the time)`}`,
    `- SPY held over the same days: ${pct(s.spyPct)}`,
    `- A plain 50-day trend rule on the same stock: ${pct(s.trendPct)}`,
  ];
  for (const b of betaSplit(rows)) {
    lines.push(
      b.beta === null
        ? `- ${b.agent}: ${b.n} ideas, ${pct(b.avgPct)}; the market-vs-skill split needs 10`
        : `- ${b.agent}: ${pct(b.avgPct)} a trade, of which the market explains ${pct(b.marketPct)} (beta ${b.beta}) and ${pct(b.alphaPct)} is left`,
    );
  }
  return lines.join("\n");
}

// --- Baselines for the lab: does the signal beat being in all the time, or a one-line forecast? ---

export interface Baselines {
  /** The strategy's average same-side move per trade, in percent (fill to exit, before costs). */
  strategyPct: number | null;
  /** Taking the same side on every day, on the same stocks, for the same hold. */
  alwaysPct: number | null;
  /** A straight-line forecast from the last 5 days' move, fitted on the years before the test. */
  regressionPct: number | null;
}

/** Same-side moves from each day's open to the close `hold` sessions later, with the 5-day move before. */
function moves(bars: readonly Bar[], hold: number, from: string, to: string, side: "long" | "short") {
  const out: { past: number; next: number }[] = [];
  const dir = side === "long" ? 1 : -1;
  for (let i = 6; i + hold - 1 < bars.length; i++) {
    const b = bars[i] as Bar;
    const exit = bars[i + hold - 1] as Bar;
    if (b.date < from || exit.date > to || !(b.open > 0)) continue;
    const prev = bars[i - 1] as Bar;
    const before = bars[i - 6] as Bar;
    out.push({ past: (prev.close / before.close - 1) * 100, next: dir * (exit.close / b.open - 1) * 100 });
  }
  return out;
}

/**
 * The two baselines a strategy has to beat out of sample: "always in" (its side, every day, on the
 * stocks it traded) and a one-feature regression (the last 5 days' move predicting the hold's move,
 * fitted before `testFrom`, trading only when the forecast favours the side).
 */
export function baselines(opts: {
  trades: readonly {
    proposal: { symbol: string; side: "long" | "short" };
    worst: { fill: number | null; exit: number | null };
  }[];
  series: ReadonlyMap<string, readonly Bar[]>;
  hold: number;
  from: string;
  testFrom: string;
  to: string;
}): Baselines {
  const avg = (xs: readonly number[]) => (xs.length ? round(mean(xs)) : null);
  const own: number[] = [];
  for (const t of opts.trades) {
    const { fill, exit } = t.worst;
    if (fill === null || exit === null || !(fill > 0)) continue;
    own.push((t.proposal.side === "long" ? 1 : -1) * (exit / fill - 1) * 100);
  }
  const side = opts.trades[0]?.proposal.side ?? "long";
  const symbols = [...new Set(opts.trades.map((t) => t.proposal.symbol))];
  const fit: { past: number; next: number }[] = [];
  const test: { past: number; next: number }[] = [];
  for (const s of symbols) {
    const bars = opts.series.get(s);
    if (!bars) continue;
    fit.push(...moves(bars, opts.hold, opts.from, opts.testFrom, side));
    test.push(...moves(bars, opts.hold, opts.testFrom, opts.to, side));
  }
  let regressionPct: number | null = null;
  if (fit.length >= 30 && test.length) {
    const mx = mean(fit.map((m) => m.past));
    const my = mean(fit.map((m) => m.next));
    const vx = fit.reduce((s, m) => s + (m.past - mx) ** 2, 0);
    const b = vx > 0 ? fit.reduce((s, m) => s + (m.past - mx) * (m.next - my), 0) / vx : 0;
    const a = my - b * mx;
    regressionPct = avg(test.filter((m) => a + b * m.past > 0).map((m) => m.next)) ?? 0;
  }
  return { strategyPct: avg(own), alwaysPct: avg(test.map((m) => m.next)), regressionPct };
}

/** The first baseline a strategy fails to beat, in plain words, or null. */
export function baselineFailure(b: Baselines): string | null {
  if (b.strategyPct === null) return null;
  if (b.alwaysPct !== null && b.strategyPct <= b.alwaysPct)
    return `no better than being in every day (${pct(b.strategyPct)} a trade vs ${pct(b.alwaysPct)})`;
  if (b.regressionPct !== null && b.strategyPct <= b.regressionPct)
    return `no better than a one-line forecast from the last 5 days (${pct(b.strategyPct)} a trade vs ${pct(b.regressionPct)})`;
  return null;
}
