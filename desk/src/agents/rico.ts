import type { Bar, Recipe } from "../core/types.ts";
import { type Idea, runSetup } from "../engine/setups.ts";

/**
 * Rico, the tape reader (agent 4). Version 0 is plain code: it runs every active recipe in its playbook
 * over the finished daily bars and proposes a plan for the next session. Version 1 (step 4) adds
 * intraday setups on minute bars: opening-range breakouts, VWAP reclaims and trend days.
 *
 * Rico proposes; it cannot alert. Every idea goes to the Risk Desk, and only champions' ideas can
 * become alerts. Challengers' ideas are logged in shadow and graded beside them.
 */
export const RICO = { name: "rico", label: "Rico, Tape" } as const;

export interface RicoIdea extends Idea {
  recipeStatus: Recipe["status"];
}

export function ricoPropose(
  bars: ReadonlyMap<string, readonly Bar[]>,
  recipes: readonly Recipe[],
): RicoIdea[] {
  const ideas: RicoIdea[] = [];
  for (const recipe of recipes) {
    if (recipe.agent !== RICO.name || recipe.status === "retired") continue;
    for (const [symbol, series] of bars) {
      const idea = runSetup(symbol, series, recipe);
      if (idea) ideas.push({ ...idea, recipeStatus: recipe.status });
    }
  }
  // Strongest first: the Risk Desk spends the daily alert budget in this order.
  return ideas.sort((a, b) => b.score - a.score || a.symbol.localeCompare(b.symbol));
}
