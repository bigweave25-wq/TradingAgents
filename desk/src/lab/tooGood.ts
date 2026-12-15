/**
 * The "looks too good" check. Real day-trading edges are thin: a rule that wins 75%+ of the time, makes
 * over 3 times what it loses, or makes its money only on its biggest positions is far more often a fill,
 * look-ahead or sizing artefact than a gift. Such a result is failed in the lab and is never promoted in
 * the league. The bar for luck already rises with every setting tried (the deflated Sharpe counts them).
 */
export const TOO_GOOD = {
  /** Fewer filled trades than this and the check says nothing. */
  minTrades: 20,
  maxWinRate: 0.75,
  maxProfitFactor: 3,
} as const;

export interface Scored {
  r: number;
  pnl: number;
}

/** The first reason a record looks too good to trust, in plain words, or null. */
export function tooGood(trades: readonly Scored[]): string | null {
  if (trades.length < TOO_GOOD.minTrades) return null;
  const wins = trades.filter((t) => t.r > 0);
  const winRate = wins.length / trades.length;
  if (winRate >= TOO_GOOD.maxWinRate)
    return `wins ${Math.round(winRate * 100)}% of ${trades.length} trades (real edges rarely go above ${TOO_GOOD.maxWinRate * 100}%)`;
  const gains = wins.reduce((s, t) => s + t.r, 0);
  const losses = -trades.filter((t) => t.r < 0).reduce((s, t) => s + t.r, 0);
  const pf = losses > 0 ? gains / losses : Number.POSITIVE_INFINITY;
  if (pf > TOO_GOOD.maxProfitFactor)
    return `makes ${Number.isFinite(pf) ? pf.toFixed(1) : "infinitely many"} times what it loses (over ${TOO_GOOD.maxProfitFactor} is rarely real)`;
  // Size: dollars per R. If the biggest quarter of positions makes all the money and the rest lose, the
  // record is about sizing, not the setup.
  const sized = trades
    .filter((t) => t.r !== 0)
    .map((t) => ({ ...t, size: Math.abs(t.pnl / t.r) }))
    .sort((a, b) => b.size - a.size);
  const top = sized.slice(0, Math.ceil(sized.length / 4));
  const rest = sized.slice(top.length);
  const sum = (xs: readonly Scored[]) => xs.reduce((s, t) => s + t.pnl, 0);
  const avgSize = (xs: readonly { size: number }[]) => xs.reduce((s, t) => s + t.size, 0) / xs.length;
  const bigger = rest.length > 0 && avgSize(top) >= 1.5 * avgSize(rest);
  if (bigger && sum(trades) > 0 && sum(rest) <= 0 && sum(top) > 0)
    return "makes money only on its biggest positions; the rest lose";
  return null;
}
