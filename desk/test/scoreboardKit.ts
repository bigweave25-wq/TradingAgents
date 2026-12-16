import type { Ledger } from "../src/core/db.ts";
import type { Proposal } from "../src/core/types.ts";
import type { Mood } from "../src/risk/mood.ts";

let n = 0;
export function idea(
  ledger: Ledger,
  o: { recipeId?: string; date: string; r: number; mood?: string; unfilled?: boolean },
): string {
  const id = `sb${n++}`;
  const p: Proposal = {
    id,
    runId: "r",
    recipeId: o.recipeId ?? "rec@1",
    agent: "rico",
    symbol: `S${n}`,
    side: "long",
    basedOn: o.date,
    entryLow: 10,
    entryHigh: 10.1,
    stop: 9,
    target1: 12,
    target2: 13,
    atr: 1,
    lastClose: 10,
    avgVolume: 2e6,
    score: 1,
    why: "",
  };
  ledger.addProposal(p, 10, "shadow");
  if (o.mood) {
    const [trend, vol] = o.mood.split("-") as [Mood["trend"], Mood["vol"]];
    ledger.saveMood(id, { date: o.date, trend, vol, label: `${trend}-${vol}`, atrPct: 1, rank: 0.5 });
  }
  ledger.saveOutcome({
    proposalId: id,
    order: "worst",
    tradeDate: o.date,
    status: o.unfilled ? "no_fill" : o.r > 0 ? "target1" : "stop",
    fill: o.unfilled ? null : 10,
    exit: o.unfilled ? null : 10 + o.r,
    r: o.r,
    pnl: o.r * 10,
  });
  return id;
}

/** `count` ideas spread over months of 2027, results cycling through `rs`. */
export function spread(
  ledger: Ledger,
  count: number,
  rs: readonly number[],
  o: { recipeId?: string; mood?: string; monthOffset?: number } = {},
): void {
  for (let i = 0; i < count; i++) {
    const month = String(1 + (o.monthOffset ?? 0) + (i % 6)).padStart(2, "0");
    const day = String(1 + Math.floor(i / 6)).padStart(2, "0");
    idea(ledger, {
      ...(o.recipeId ? { recipeId: o.recipeId } : {}),
      ...(o.mood ? { mood: o.mood } : {}),
      date: `2027-${month}-${day}`,
      r: rs[i % rs.length] as number,
    });
  }
}
