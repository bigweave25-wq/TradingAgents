import type { GradedRow, Ledger } from "../core/db.ts";
import type { Bar, Side } from "../core/types.ts";
import { type LearningEntry, logLearning } from "../report/learningLog.ts";
import { tCritical } from "./paired.ts";

/**
 * Forward tests: filters the desk's research found promising on old data, checked on the desk's own new
 * graded ideas only. Each one is written down here, with the day it starts counting, before any idea it
 * judges was graded, so the test can't be bent to fit its result. Every graded, filled stock idea is
 * tagged with whether it would have passed each filter, from that stock's and SPY's daily bars up to the
 * idea's signal day (never a bar after it), and each week the ideas a filter keeps are set beside the ones
 * it would have dropped, month by month.
 *
 * In shadow, always: nothing here sizes, vetoes, alerts or changes a recipe, and nothing in the trade
 * paths imports this file (a test checks). A filter that proves itself is reported as one worth switching
 * on; switching it on is a code change for the owner to approve.
 */
export interface Experiment {
  id: string;
  /** What the filter keeps, in plain words. */
  title: string;
  /** Where the idea came from. */
  source: string;
  /** The first signal day (based_on) that counts. Nothing earlier is tagged. */
  since: string;
  /** True to keep the idea, false to drop it, null when the bars can't say. */
  keeps: (ctx: TagContext) => boolean | null;
}

export interface TagContext {
  side: Side;
  /** The stock's daily bars up to and including the signal day. */
  bars: readonly Bar[];
  /** SPY's daily bars up to and including the signal day. */
  spy: readonly Bar[];
}

export const FORWARD = {
  /** Ideas each side of a filter (kept and dropped) before it gets a verdict. */
  minEach: 30,
  /** Months with ideas on both sides before it gets a verdict. */
  minMonths: 4,
  /** Two-sided level, split across every filter tested at once. */
  alpha: 0.05,
  /** Most stocks whose bars one weekly run fetches; the rest are tagged on later runs. */
  maxSymbols: 150,
} as const;

/** The first signal day after the ledger was started fresh; no filter below was chosen from these ideas. */
const SINCE = "2026-12-16";

const sma = (bars: readonly Bar[], n: number): number | null =>
  bars.length < n ? null : bars.slice(-n).reduce((a, b) => a + b.close, 0) / n;

/** The percent move over the last `n` sessions, or null without them. */
function moveOver(bars: readonly Bar[], n: number): number | null {
  if (bars.length <= n) return null;
  const now = (bars.at(-1) as Bar).close;
  const then = (bars.at(-1 - n) as Bar).close;
  return then > 0 ? now / then - 1 : null;
}

/** Above (a long) or below (a short) a level; null when there is no level. */
const withSide = (side: Side, close: number, level: number | null) =>
  level === null ? null : side === "long" ? close > level : close < level;

export const EXPERIMENTS: readonly Experiment[] = [
  {
    id: "trend-200d",
    title: "the stock is on the trade's side of its own 200-day average",
    source: "research Dec 17: trend-following filters held up best on swing trades",
    since: SINCE,
    keeps: ({ side, bars }) => {
      const last = bars.at(-1);
      return last ? withSide(side, last.close, sma(bars, 200)) : null;
    },
  },
  {
    id: "rs-spy-63d",
    title: "the stock beat SPY over the last 63 sessions (a short: lagged it)",
    source: "research Dec 16: relative strength against SPY was a real filter",
    since: SINCE,
    keeps: ({ side, bars, spy }) => {
      const mine = moveOver(bars, 63);
      const market = moveOver(spy, 63);
      if (mine === null || market === null) return null;
      return side === "long" ? mine > market : mine < market;
    },
  },
  {
    id: "spy-50d",
    title: "SPY is on the trade's side of its 50-day average",
    source: "research Dec 16: skipping longs with SPY under its 50-day helped swings",
    since: SINCE,
    keeps: ({ side, spy }) => {
      const last = spy.at(-1);
      return last ? withSide(side, last.close, sma(spy, 50)) : null;
    },
  },
  {
    id: "volume-1p5x",
    title: "the signal day traded 1.5 times its 50-day average volume",
    source: "research Dec 16: no edge found; kept as a check that this test doesn't find noise",
    since: SINCE,
    keeps: ({ bars }) => {
      if (bars.length < 51) return null;
      const before = bars.slice(-51, -1);
      const usual = before.reduce((a, b) => a + b.volume, 0) / before.length;
      return usual > 0 ? (bars.at(-1) as Bar).volume >= 1.5 * usual : null;
    },
  },
];

type Tags = Record<string, Record<string, 1 | 0 | null>>;
const TAGS = "experiments:tags";
const VERDICTS = "experiments:verdicts";

function readJson<T>(ledger: Ledger, key: string, fallback: T): T {
  try {
    return JSON.parse(ledger.getState(key) ?? "") as T;
  } catch {
    return fallback;
  }
}

export const experimentTags = (ledger: Ledger): Tags => readJson<Tags>(ledger, TAGS, {});

/** A stock symbol (crypto pairs and futures stand-ins are left out). */
const isStock = (symbol: string) => /^[A-Z.]{1,6}$/.test(symbol);

/** The graded, filled stock ideas a forward test can count, oldest first. */
export function countable(graded: readonly GradedRow[], since = SINCE): GradedRow[] {
  return graded
    .filter((g) => g.worst.fill !== null && isStock(g.proposal.symbol) && g.proposal.basedOn >= since)
    .sort((a, b) => a.worst.tradeDate.localeCompare(b.worst.tradeDate));
}

/** Tags for one idea, from bars cut at its signal day. */
export function tagIdea(
  idea: { side: Side; basedOn: string },
  bars: readonly Bar[],
  spy: readonly Bar[],
  experiments: readonly Experiment[] = EXPERIMENTS,
): Record<string, 1 | 0 | null> {
  const ctx: TagContext = {
    side: idea.side,
    bars: bars.filter((b) => b.date <= idea.basedOn),
    spy: spy.filter((b) => b.date <= idea.basedOn),
  };
  // A signal day the bars don't reach can't be read.
  const reached = ctx.bars.at(-1)?.date === idea.basedOn;
  const out: Record<string, 1 | 0 | null> = {};
  for (const e of experiments) {
    if (idea.basedOn < e.since) continue;
    const keep = reached ? e.keeps(ctx) : null;
    out[e.id] = keep === null ? null : keep ? 1 : 0;
  }
  return out;
}

/**
 * Tags every countable idea that has none yet, fetching each stock's bars once (at most
 * FORWARD.maxSymbols a run). A stock whose bars can't be fetched is left for the next run.
 */
export async function tagNewIdeas(opts: {
  ledger: Ledger;
  spy: readonly Bar[] | null;
  bars: (symbol: string) => Promise<readonly Bar[] | null>;
  experiments?: readonly Experiment[];
}): Promise<{ tagged: number; symbols: number; left: number }> {
  const { ledger, spy, bars } = opts;
  const experiments = opts.experiments ?? EXPERIMENTS;
  const tags = experimentTags(ledger);
  const todo = countable(ledger.graded()).filter((g) => !tags[g.proposal.id]);
  if (!spy || todo.length === 0) return { tagged: 0, symbols: 0, left: todo.length };
  const symbols = [...new Set(todo.map((g) => g.proposal.symbol))];
  let tagged = 0;
  for (const symbol of symbols.slice(0, FORWARD.maxSymbols)) {
    let series: readonly Bar[] | null = null;
    try {
      series = await bars(symbol);
    } catch {
      series = null;
    }
    if (!series) continue;
    for (const g of todo.filter((x) => x.proposal.symbol === symbol)) {
      tags[g.proposal.id] = tagIdea(g.proposal, series, spy, experiments);
      tagged++;
    }
  }
  ledger.setState(TAGS, JSON.stringify(tags));
  return { tagged, symbols: Math.min(symbols.length, FORWARD.maxSymbols), left: todo.length - tagged };
}

export type ForwardVerdict = "too few" | "no clear difference" | "keeping helps" | "keeping hurts";

export interface ForwardResult {
  id: string;
  title: string;
  kept: { n: number; avgR: number | null };
  dropped: { n: number; avgR: number | null };
  /** Months with ideas on both sides. */
  months: number;
  /** Average over those months of (kept average minus dropped average), in R. */
  gapR: number | null;
  t: number | null;
  needT: number | null;
  /** Did the older and the newer half of those months agree in sign with the whole? */
  halvesAgree: boolean | null;
  verdict: ForwardVerdict;
}

const mean = (xs: readonly number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
const round2 = (x: number | null) => (x === null ? null : Math.round(x * 100) / 100);

/**
 * Each filter's forward record: the kept ideas against the dropped ones, by month (ideas in one month move
 * together, so a month counts once), with a t on the monthly gaps that must clear Student's t at
 * FORWARD.alpha two-sided, split across every filter, and an older and newer half that agree. Short of
 * that, or of FORWARD.minEach ideas a side over FORWARD.minMonths months, it is noise and says so.
 */
export function forwardResults(
  graded: readonly GradedRow[],
  tags: Tags,
  experiments: readonly Experiment[] = EXPERIMENTS,
): ForwardResult[] {
  const ideas = countable(graded);
  return experiments.map((e) => {
    const kept: GradedRow[] = [];
    const dropped: GradedRow[] = [];
    for (const g of ideas) {
      const tag = tags[g.proposal.id]?.[e.id];
      if (tag === 1) kept.push(g);
      else if (tag === 0) dropped.push(g);
    }
    const byMonth = new Map<string, { k: number[]; d: number[] }>();
    const add = (g: GradedRow, side: "k" | "d") => {
      const m = g.worst.tradeDate.slice(0, 7);
      const cell = byMonth.get(m) ?? { k: [], d: [] };
      cell[side].push(g.worst.r);
      byMonth.set(m, cell);
    };
    for (const g of kept) add(g, "k");
    for (const g of dropped) add(g, "d");
    const gaps = [...byMonth.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .filter(([, c]) => c.k.length && c.d.length)
      .map(([, c]) => (mean(c.k) as number) - (mean(c.d) as number));
    const months = gaps.length;
    const gapR = mean(gaps);
    let t: number | null = null;
    if (months >= 2 && gapR !== null) {
      const sd = Math.sqrt(gaps.reduce((a, g) => a + (g - gapR) ** 2, 0) / (months - 1));
      t = sd > 0 ? gapR / (sd / Math.sqrt(months)) : null;
    }
    const needT = months >= 2 ? tCritical(FORWARD.alpha / (2 * experiments.length), months - 1) : null;
    const half = Math.floor(months / 2);
    const older = mean(gaps.slice(0, half));
    const newer = mean(gaps.slice(months - half));
    const halvesAgree =
      half >= 1 && gapR !== null && older !== null && newer !== null
        ? Math.sign(older) === Math.sign(gapR) && Math.sign(newer) === Math.sign(gapR)
        : null;
    const enough = kept.length >= FORWARD.minEach && dropped.length >= FORWARD.minEach;
    let verdict: ForwardVerdict = "too few";
    if (enough && months >= FORWARD.minMonths) {
      const clear = t !== null && needT !== null && Math.abs(t) >= needT && halvesAgree === true;
      verdict = !clear ? "no clear difference" : (gapR ?? 0) > 0 ? "keeping helps" : "keeping hurts";
    }
    return {
      id: e.id,
      title: e.title,
      kept: { n: kept.length, avgR: round2(mean(kept.map((g) => g.worst.r))) },
      dropped: { n: dropped.length, avgR: round2(mean(dropped.map((g) => g.worst.r))) },
      months,
      gapR: round2(gapR),
      t: round2(t),
      needT,
      halvesAgree,
      verdict,
    };
  });
}

const fmtR = (r: number | null) => (r === null ? "n/a" : `${r >= 0 ? "+" : ""}${r.toFixed(2)}R`);

/** One filter's weekly line. */
export function forwardLine(r: ForwardResult): string {
  const kept = `kept ${r.kept.n} at ${fmtR(r.kept.avgR)}`;
  const counts = `${kept}, dropped ${r.dropped.n} at ${fmtR(r.dropped.avgR)}`;
  if (r.verdict === "too few")
    return `${r.id}: too few yet (${counts}; needs ${FORWARD.minEach} a side over ${FORWARD.minMonths} months, has ${r.months}).`;
  const halves = r.halvesAgree ? "agree" : "disagree";
  const stat = `monthly gap ${fmtR(r.gapR)}, t ${r.t ?? "n/a"} (needs ${r.needT ?? "n/a"}), halves ${halves}`;
  if (r.verdict === "keeping helps")
    return `${r.id}: KEEPING HELPS (${counts}; ${stat}). Worth switching on, as a change for you to approve.`;
  if (r.verdict === "keeping hurts")
    return `${r.id}: the ideas it would drop did better (${counts}; ${stat}). Not worth switching on.`;
  return `${r.id}: no clear difference (${counts}; ${stat}).`;
}

/**
 * The weekly round: tag new ideas, score every filter, log each verdict that changed in the learning log,
 * and return the FORWARD TESTS block. Never throws: a failure is one line, and nothing else is touched.
 */
export async function forwardRound(opts: {
  ledger: Ledger;
  spy: readonly Bar[] | null;
  bars: (symbol: string) => Promise<readonly Bar[] | null>;
  today: string;
}): Promise<string[]> {
  const { ledger, today } = opts;
  try {
    const run = await tagNewIdeas(opts);
    const results = forwardResults(ledger.graded(), experimentTags(ledger));
    const before = readJson<Record<string, ForwardVerdict>>(ledger, VERDICTS, {});
    const changed: LearningEntry[] = results
      .filter((r) => r.verdict !== (before[r.id] ?? "too few"))
      .map((r) => ({ on: today, kind: "experiment" as const, subject: r.id, text: forwardLine(r) }));
    logLearning(ledger, changed);
    ledger.setState(VERDICTS, JSON.stringify(Object.fromEntries(results.map((r) => [r.id, r.verdict]))));
    const lines = [
      "FORWARD TESTS (research filters, checked on the desk's new graded ideas only; none is switched on):",
      ...results.map((r) => `- ${forwardLine(r)}`),
    ];
    if (!opts.spy) lines.push("- No SPY prices this run, so no new ideas were tagged.");
    else if (run.left) lines.push(`- ${run.left} ideas wait to be tagged on a later run.`);
    return lines;
  } catch (error) {
    return [`FORWARD TESTS: could not run (${(error as Error).message}); nothing was changed.`];
  }
}
