import type { GradedRow } from "../core/db.ts";
import type { Verdict } from "../core/types.ts";

/**
 * Ivan's calls, scored. Ivan is advisory: he never blocks an alert. This checks whether his verdicts
 * mean anything, by grouping graded alerts (worst case, filled only) under what he said about each.
 * If "veto" alerts do no worse than "ok" ones, his opinion is noise and should be read that way.
 */
export interface IvanRow {
  verdict: "ok" | "caution" | "veto";
  trades: number;
  avgR: number | null;
  winRate: number | null;
}

export const IVAN_VERDICTS = ["ok", "caution", "veto"] as const;

/** One row per verdict, in the order ok, caution, veto. */
export function ivanScore(graded: readonly GradedRow[], verdicts: readonly Verdict[]): IvanRow[] {
  const said = new Map<string, IvanRow["verdict"]>();
  for (const v of verdicts) {
    const word = v.reason.split(":")[0]?.trim();
    if (word === "ok" || word === "caution" || word === "veto") said.set(v.proposalId, word);
  }
  return IVAN_VERDICTS.map((verdict) => {
    const rs = graded
      .filter((g) => g.alerted && g.worst.fill !== null && said.get(g.proposal.id) === verdict)
      .map((g) => g.worst.r);
    return {
      verdict,
      trades: rs.length,
      avgR: rs.length ? rs.reduce((a, b) => a + b, 0) / rs.length : null,
      winRate: rs.length ? rs.filter((r) => r > 0).length / rs.length : null,
    };
  });
}

const r = (x: number | null) => (x === null ? "–" : `${x >= 0 ? "+" : ""}${x.toFixed(2)}R`);
const pct = (x: number | null) => (x === null ? "–" : `${Math.round(x * 100)}%`);
const LABEL: Record<IvanRow["verdict"], string> = {
  ok: "Nothing material",
  caution: "Caution",
  veto: "Would skip it",
};

/** The dashboard section. Counts and averages only: Ivan's written cases stay off the public page. */
export function ivanSection(rows: readonly IvanRow[]): string {
  const total = rows.reduce((s, row) => s + row.trades, 0);
  const body = total
    ? `<div class="wrap"><table>
<thead><tr><th>Ivan said</th><th class="num">Alerts</th><th class="num">Avg R</th><th class="num">Win %</th></tr></thead>
<tbody>
${rows
  .map(
    (row) =>
      `<tr><td>${LABEL[row.verdict]}</td><td class="num">${row.trades}</td><td class="num">${r(row.avgR)}</td><td class="num">${pct(row.winRate)}</td></tr>`,
  )
  .join("\n")}
</tbody></table></div>`
    : `<p class="empty">No graded alerts with Ivan's case against yet.</p>`;
  return `<h2>Ivan's calls, scored</h2>
<p class="sub">Ivan's case against is advisory. Graded alerts (worst case) grouped by what he said: if "would skip it" does no worse than "nothing material", read his warnings as noise.</p>
${body}`;
}
