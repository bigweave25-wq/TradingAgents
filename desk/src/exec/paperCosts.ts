import type { Bar, Proposal } from "../core/types.ts";
import type { Costs } from "../engine/grade.ts";
import { harshCosts } from "../lab/lab.ts";

/**
 * Paper trades pay the lab's harsh costs, not the desk's base guess: three times the slippage (at least
 * 10 bps a side), more at the open and for small caps, borrow for shorts. On top of that, a session that
 * opened 3% or more away from the prior close (a gapper) pays 10 bps more, and a stock with a float of
 * 50M shares or fewer 20 bps more, unless it already paid the small-cap charge.
 */
export const PAPER_EXTRA = { gapPct: 3, gapBps: 10, smallFloat: 50e6, floatBps: 20 } as const;

export function paperCosts(
  base: Costs,
  p: Pick<Proposal, "side" | "lastClose" | "avgVolume" | "why" | "anchor">,
  opts: { session?: Bar | null; prev?: Bar | null; floatShares?: number | null; holdDays?: number } = {},
): Costs {
  const harsh = harshCosts("large", base)(p as Proposal, opts.holdDays ?? 1);
  let extra = 0;
  if (opts.session && opts.prev && opts.prev.close > 0) {
    const gap = Math.abs(opts.session.open / opts.prev.close - 1) * 100;
    if (gap >= PAPER_EXTRA.gapPct) extra += PAPER_EXTRA.gapBps;
  }
  const smallCap = p.lastClose * p.avgVolume < 20_000_000;
  if (
    !smallCap &&
    opts.floatShares != null &&
    opts.floatShares > 0 &&
    opts.floatShares <= PAPER_EXTRA.smallFloat
  )
    extra += PAPER_EXTRA.floatBps;
  return { ...base, ...harsh, slippageBps: harsh.slippageBps + extra };
}
