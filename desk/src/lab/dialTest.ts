import { fmtR, table } from "../core/report.ts";
import type { Bar, DeskConfig, Recipe } from "../core/types.ts";
import type { DailyBarsProvider } from "../data/provider.ts";
import { loadSeries, replay } from "./backtest.ts";
import { type Summary, summarize } from "./stats.ts";

/**
 * The three-step trend dial against the live two-step one, on the same recipes, stocks and dates, at the
 * lab's worst-case fills. The three-step dial goes live only if it wins on BOTH counts: more total R across
 * the recipes and no deeper drawdown, with at least DIAL_TEST.minTrades trades to judge by. Anything less
 * and the live desk keeps the two-step dial.
 */
export const DIAL_TEST = { minTrades: 30 } as const;

export interface DialRow {
  recipe: string;
  two: Summary;
  three: Summary;
}

export interface DialVerdict {
  rows: DialRow[];
  totalTwo: number;
  totalThree: number;
  drawdownTwo: number;
  drawdownThree: number;
  trades: number;
  threeWins: boolean;
  why: string;
}

export function compareDials(
  recipes: readonly Recipe[],
  series: ReadonlyMap<string, readonly Bar[]>,
  config: DeskConfig,
  from: string,
  to: string | undefined,
  regimeBars: readonly Bar[] | null,
): DialVerdict {
  const rows: DialRow[] = [];
  const allTwo = [];
  const allThree = [];
  for (const recipe of recipes) {
    const two = replay(recipe, series, config, from, to, regimeBars, { dial: 2 }).map((t) => t.worst);
    const three = replay(recipe, series, config, from, to, regimeBars, { dial: 3 }).map((t) => t.worst);
    allTwo.push(...two);
    allThree.push(...three);
    rows.push({ recipe: recipe.name, two: summarize(two), three: summarize(three) });
  }
  const a = summarize(allTwo);
  const b = summarize(allThree);
  const trades = Math.min(a.filled, b.filled);
  const round = (x: number) => Math.round(x * 100) / 100;
  const verdict = { rows, totalTwo: round(a.totalR), totalThree: round(b.totalR) };
  const dd = { drawdownTwo: round(a.maxDrawdownR), drawdownThree: round(b.maxDrawdownR), trades };
  if (!regimeBars || !config.regime)
    return { ...verdict, ...dd, threeWins: false, why: "no trend data, so nothing to compare" };
  if (trades < DIAL_TEST.minTrades)
    return {
      ...verdict,
      ...dd,
      threeWins: false,
      why: `only ${trades} trades, under the ${DIAL_TEST.minTrades} needed to judge`,
    };
  const more = b.totalR > a.totalR;
  const shallower = b.maxDrawdownR <= a.maxDrawdownR;
  const threeWins = more && shallower;
  const why = threeWins
    ? "the three-step dial made more and fell less: worth switching on"
    : !more
      ? "the three-step dial made no more than the two-step one: keep the two-step dial"
      : "the three-step dial made more but fell further: keep the two-step dial";
  return { ...verdict, ...dd, threeWins, why };
}

export async function dialTest(
  provider: DailyBarsProvider,
  recipes: readonly Recipe[],
  config: DeskConfig,
  symbols: readonly string[],
  from: string,
  to?: string,
): Promise<DialVerdict> {
  console.log(`Trend dial test, two-step (live) vs three-step, from ${from} on ${symbols.length} stocks`);
  const { series, regimeBars } = await loadSeries(provider, symbols, recipes, config, from, to);
  const v = compareDials(recipes, series, config, from, to, regimeBars);
  table(
    ["Recipe", "2-step trades", "2-step avg", "3-step trades", "3-step avg"],
    v.rows.map((r) => [
      r.recipe,
      String(r.two.filled),
      fmtR(r.two.avgR),
      String(r.three.filled),
      fmtR(r.three.avgR),
    ]),
  );
  console.log(
    `\nTotal: two-step ${fmtR(v.totalTwo)} (worst drop ${fmtR(-v.drawdownTwo)}), three-step ${fmtR(v.totalThree)} (worst drop ${fmtR(-v.drawdownThree)})`,
  );
  console.log(`Verdict: ${v.why}`);
  return v;
}
