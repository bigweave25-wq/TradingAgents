// The plain alert format: one line a beginner can act on, a link to the idea's card in the phone app,
// and a short follow-up when an alerted idea hits its target or stop. Paper only: nothing here trades.
import type { ProposalRow } from "../core/db.ts";
import type { Outcome, Proposal } from "../core/types.ts";

/** 1 to 10: where a setup's strength ranks among every idea logged (5 with too few to compare). */
export function scoreRank(all: readonly number[], score: number): number {
  if (all.length < 2) return 5;
  const below = all.filter((x) => x < score).length;
  return Math.max(1, Math.min(10, Math.ceil(((below + 1) / all.length) * 10)));
}

const usd = (x: number) => `$${x.toFixed(2)}`;

/** e.g. "AAPL Buy 8/10: buy $190.00, sell $196.00, out at $187.00. Why: ..." */
export function plainLine(
  p: Pick<Proposal, "symbol" | "side" | "entryLow" | "entryHigh" | "target1" | "stop" | "why">,
  score10: number,
): string {
  const long = p.side === "long";
  const entry = usd(long ? p.entryHigh : p.entryLow);
  const why = p.why.replace(/\s+/g, " ").trim();
  const s10 = Number.isInteger(score10) ? String(score10) : score10.toFixed(2);
  return long
    ? `${p.symbol} Buy ${s10}/10: buy ${entry}, sell ${usd(p.target1)}, out at ${usd(p.stop)}. Why: ${why}`
    : `${p.symbol} Short ${s10}/10: sell ${entry}, buy back ${usd(p.target1)}, out at ${usd(p.stop)}. Why: ${why}`;
}

/**
 * The phone app's address: DESK_APP_URL when set, otherwise the repository's GitHub Pages site while
 * running in GitHub Actions. Null when neither is known, and then alerts carry no link.
 */
export function appUrl(env: NodeJS.ProcessEnv = process.env): string | null {
  const set = env.DESK_APP_URL?.trim();
  if (set) return set.replace(/\/+$/, "");
  const repo = env.GITHUB_REPOSITORY;
  if (!repo || !/^[\w.-]+\/[\w.-]+$/.test(repo)) return null;
  const [owner, name] = repo.split("/") as [string, string];
  return `https://${owner.toLowerCase()}.github.io/${name}/app`;
}

/** A link straight to one idea's card in the app. */
export const cardLink = (base: string, proposalId: string) =>
  `${base}/#idea/${encodeURIComponent(proposalId)}`;

/** The alert as sent: the plain line and the card link first, the full detail below. */
export function plainAlert(plain: string, link: string | null, detail: string): string {
  return [plain, ...(link ? [`Open the card: ${link}`] : []), "", "Details:", detail].join("\n");
}

/** A follow-up for an alerted idea that hit its target or stop; null for any other result. */
export function followUp(
  p: Pick<ProposalRow, "symbol" | "side">,
  worst: Outcome,
  link: string | null,
): string | null {
  const r = `${worst.r >= 0 ? "+" : ""}${worst.r.toFixed(2)}R`;
  const tail = link ? `\nCard: ${link}` : "";
  if (worst.status === "target1" || worst.status === "target2")
    return `${p.symbol} hit its target (${p.side === "long" ? "Buy" : "Short"}): ${r} on paper.${tail}`;
  if (worst.status === "stop")
    return `${p.symbol} was stopped out (${p.side === "long" ? "Buy" : "Short"}): ${r} on paper. The small loss was the plan.${tail}`;
  return null;
}
