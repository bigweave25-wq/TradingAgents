// One rule you wrote, through the lab's usual checks on each stock market: harsh costs, out-of-sample
// only, the untouched final months, the luck filter, buy-and-hold SPY, then Monte Carlo and look-ahead.

import type { Ledger } from "../core/db.ts";
import type { Recipe } from "../core/types.ts";
import {
  deepJudge,
  fmtR,
  judge,
  type LabGroup,
  MARKET_LABEL,
  replayCandidate,
  variantsTried,
} from "./lab.ts";

const cap = (s: string) => (s[0]?.toUpperCase() ?? "") + s.slice(1);

export interface RuleResult {
  passed: boolean;
  lines: string[];
}

export function testRule(
  recipe: Recipe,
  groups: readonly LabGroup[],
  ledger: Ledger,
  mcRuns?: number,
): RuleResult {
  const lines: string[] = [];
  let passed = false;
  for (const group of groups.filter((g) => g.market !== "crypto")) {
    const r = replayCandidate(recipe, group, "single", ledger);
    const c = r.candidate;
    const reason = judge(r, group, variantsTried(ledger)) ?? deepJudge(c, group, mcRuns);
    c.verdict = reason ? "failed" : "survivor";
    c.reason = reason ?? "passed every check";
    if (!reason) passed = true;
    const record =
      c.oos.trades > 0
        ? `${c.oos.trades} test trades, ${fmtR(c.oos.avgR)} average, wins ${Math.round((c.oos.winRate ?? 0) * 100)}%`
        : "no trades in the test years";
    lines.push(
      `${cap(MARKET_LABEL[group.market])}: ${reason ? `failed, ${reason}` : "PASSED every check"} (${record}).`,
    );
  }
  if (lines.length === 0) lines.push("No stock prices to test on tonight; it stays queued.");
  return { passed, lines };
}
