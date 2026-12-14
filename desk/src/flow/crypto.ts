import { CRYPTO_SUFFIX } from "../core/buckets.ts";
import type { Ledger } from "../core/db.ts";
import type { Bar, DeskConfig, Proposal, Recipe } from "../core/types.ts";
import { type DailyBarsProvider, DataError } from "../data/provider.ts";
import { runSetup } from "../engine/setups.ts";
import { type ReviewResult, review } from "./review.ts";

export interface CryptoIdea {
  proposal: Proposal;
  /** Coins, to six decimals: crypto trades in fractions. */
  quantity: number;
  riskDollars: number;
  text: string;
}

export interface CryptoResult {
  review: ReviewResult;
  /** The last finished UTC day the ideas were drawn from. */
  day: string | null;
  ideas: CryptoIdea[];
  /** Logged and graded, but over today's crypto budget or too small to size. */
  logged: number;
  repeats: number;
  dataErrors: string[];
  /** Why nothing is sent today, if so: the kill switch or the drawdown halt. */
  stopped: string | null;
}

const price = (p: number) =>
  `$${p.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: p < 1 ? 6 : 2 })}`;

/**
 * The crypto desk: the champion recipes run over each pair's finished UTC days, once a day after
 * midnight UTC. Crypto trades every day, so its ideas are for the next UTC day and are graded on that
 * day's bar, like a day trade. They keep their own record: no paper ticket, no money-gate count, and
 * their P&L never touches the stock account or its stops. Paper only; nothing is ordered anywhere.
 */
export async function cryptoScan(opts: {
  ledger: Ledger;
  config: DeskConfig;
  recipes: readonly Recipe[];
  provider: DailyBarsProvider;
  now?: Date;
}): Promise<CryptoResult> {
  const { ledger, config } = opts;
  const now = opts.now ?? new Date();
  const reviewed = await review(ledger, config, opts.provider, now);
  const result: CryptoResult = {
    review: reviewed,
    day: null,
    ideas: [],
    logged: 0,
    repeats: 0,
    dataErrors: [...reviewed.skipped],
    stopped: null,
  };
  const c = config.crypto;
  if (!c || c.symbols.length === 0) return result;

  const bars = new Map<string, Bar[]>();
  for (const symbol of c.symbols) {
    try {
      bars.set(symbol, await opts.provider.dailyBars(symbol));
    } catch (error) {
      if (!(error instanceof DataError)) throw error;
      result.dataErrors.push(`${symbol}: ${error.message}`);
    }
  }
  const day =
    [...bars.values()]
      .map((b) => b.at(-1)?.date ?? "")
      .sort()
      .at(-1) || null;
  result.day = day;
  if (!day) return result;

  if (ledger.getState("kill_switch") === "on") result.stopped = "kill switch is on";
  else if (ledger.getState("halted") === "on") result.stopped = "the desk is halted";

  const runId = ledger.startRun("crypto", `day after ${day}`);
  const champions = opts.recipes.filter((r) => r.agent === "rico" && r.status === "champion");
  const ideas = champions
    .flatMap((recipe) =>
      [...bars]
        .filter(([, series]) => series.at(-1)?.date === day)
        .map(([symbol, series]) => runSetup(symbol, series, recipe)),
    )
    .filter((i) => i !== null)
    .sort((a, b) => b.score - a.score || a.symbol.localeCompare(b.symbol));

  const alreadyToday = ledger
    .proposals()
    .filter((p) => p.basedOn === day && p.recipeId.endsWith(CRYPTO_SUFFIX) && p.status === "alerted").length;
  let budget = Math.max(0, c.maxPerDay - alreadyToday);
  const symbolsToday = new Set<string>();
  const riskDollars = (config.account.size * c.riskPerTradePct) / 100;
  for (const idea of ideas) {
    const recipeId = `${idea.recipeId}${CRYPTO_SUFFIX}`;
    if (ledger.hasProposal(recipeId, idea.symbol, idea.basedOn)) {
      result.repeats++;
      continue;
    }
    const proposal: Proposal = { ...idea, recipeId, id: `${idea.basedOn}:${idea.symbol}:${recipeId}`, runId };
    const far = proposal.side === "long" ? proposal.entryHigh : proposal.entryLow;
    const perCoin = Math.abs(far - proposal.stop);
    const maxValue = (config.account.size * config.risk.maxPositionPct) / 100;
    const quantity =
      perCoin > 0 ? Math.floor(Math.min(riskDollars / perCoin, maxValue / far) * 1e6) / 1e6 : 0;
    const send = budget > 0 && quantity > 0 && !symbolsToday.has(proposal.symbol) && !result.stopped;
    ledger.addProposal(proposal, quantity, send ? "alerted" : "shadow");
    ledger.addVerdict({
      proposalId: proposal.id,
      by: "risk-desk",
      kind: "comment",
      reason: send
        ? `crypto, own record: ${quantity} at $${(quantity * perCoin).toFixed(2)} risk`
        : quantity <= 0
          ? "crypto: too small to size"
          : "crypto: over today's crypto budget, graded in shadow",
    });
    if (!send) {
      result.logged++;
      continue;
    }
    budget--;
    symbolsToday.add(proposal.symbol);
    const verb = proposal.side === "long" ? "BUY" : "SELL SHORT";
    const text = [
      `CRYPTO IDEA (paper, own record): ${verb} ${proposal.symbol}`,
      `Entry ${price(proposal.entryLow)} to ${price(proposal.entryHigh)}, stop ${price(proposal.stop)}`,
      `Targets ${price(proposal.target1)} then ${price(proposal.target2)}`,
      `Size ${quantity} (${price(quantity * perCoin)} at risk, ${c.riskPerTradePct}% of the $${config.account.size.toLocaleString("en-US")} paper account)`,
      `For the UTC day after ${day}; out by the end of that day.`,
      `Why: ${proposal.why}`,
      "Paper only: nothing is ordered. Crypto keeps its own record, outside the money gate.",
    ].join("\n");
    result.ideas.push({ proposal, quantity, riskDollars: quantity * perCoin, text });
  }
  ledger.finishRun(
    runId,
    ideas.length === 0
      ? "ran: no crypto setups"
      : `${result.ideas.length} crypto ideas, ${result.logged} logged only, ${result.repeats} repeats`,
  );
  return result;
}
