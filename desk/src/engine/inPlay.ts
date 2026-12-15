import type { Bar } from "../core/types.ts";
import { atr } from "./indicators.ts";

/** A gap this big from the prior close, or a move this many ATRs, puts a stock "in play" today. */
export const IN_PLAY = { gapPct: 2, atrMove: 1, atrDays: 14 } as const;

export interface InPlay {
  /** Today's open against the prior close, in percent. */
  gapPct: number;
  /** Today's price against the prior close, in 14-day ATRs. */
  atrMove: number | null;
  inPlay: boolean;
}

/**
 * Same-day mode's filter for the day's biggest movers: is this stock moving more than usual today?
 * `prior` is the completed daily bars (last one = the prior session); `today` is today's bar so far.
 * Uses price only: the free live feed sees one exchange's volume, so relative volume would mislead.
 */
export function inPlay(prior: readonly Bar[], today: Pick<Bar, "open" | "close">): InPlay | null {
  const prevClose = prior.at(-1)?.close;
  if (!prevClose || prevClose <= 0) return null;
  const gapPct = ((today.open - prevClose) / prevClose) * 100;
  const range = atr(prior, IN_PLAY.atrDays);
  const atrMove = range && range > 0 ? (today.close - prevClose) / range : null;
  const hot =
    Math.abs(gapPct) >= IN_PLAY.gapPct || (atrMove !== null && Math.abs(atrMove) >= IN_PLAY.atrMove);
  return { gapPct, atrMove, inPlay: hot };
}

/** "in play (gap +3.1%, +1.4 ATR)", for the alert's why and for the lab to grade in-play vs. not. */
export function inPlayTag(p: InPlay): string {
  const sign = (n: number) => (n >= 0 ? "+" : "");
  const move = p.atrMove === null ? "" : `, ${sign(p.atrMove)}${p.atrMove.toFixed(1)} ATR`;
  return `in play (gap ${sign(p.gapPct)}${p.gapPct.toFixed(1)}%${move})`;
}
