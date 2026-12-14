import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ScoutLead } from "../agents/scout.ts";
import type { LeagueChange, LeagueTable } from "../lab/league.ts";

/** A hand-written change to the desk, from desk/changelog.json. */
export interface CodeChange {
  date: string;
  change: "added" | "changed" | "removed";
  what: string;
  why: string;
}

export function loadChangelog(path = join(import.meta.dirname, "..", "..", "changelog.json")): CodeChange[] {
  return JSON.parse(readFileSync(path, "utf8")) as CodeChange[];
}

const esc = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const r = (x: number | null) => (x === null ? "–" : `${x >= 0 ? "+" : ""}${x.toFixed(2)}R`);
const pct = (x: number | null) => (x === null ? "–" : `${Math.round(x * 100)}%`);

/** The league page: the table, what the league changed, the scout's leads and the desk's changelog. */
export function leagueHtml(input: {
  table: LeagueTable | null;
  changes: readonly LeagueChange[];
  scout: { at: string; leads: ScoutLead[] } | null;
  changelog: readonly CodeChange[];
}): string {
  const { table, changes, scout, changelog } = input;
  const order = { champion: 0, challenger: 1, retired: 2 } as const;
  const rows = table
    ? [...table.rows]
        .sort((a, b) => order[a.status] - order[b.status] || (b.holdout.avgR ?? -9) - (a.holdout.avgR ?? -9))
        .map(
          (x) =>
            `<tr class="${x.status}"><td class="sym">${esc(x.name)}</td><td>${x.status}</td><td>${x.side}</td><td class="num">${r(x.holdout.avgR)}</td><td class="num">${x.holdout.trades}</td><td class="num">${r(x.mc.medianAvgR)}</td><td class="num">${pct(x.mc.positiveShare)}</td><td class="num">${r(x.forward.avgR)}</td><td class="num">${x.forward.graded}</td></tr>`,
        )
    : [];
  const events = [
    ...changes.map((c) => ({
      date: c.at.slice(0, 10),
      kind: c.action,
      what: c.name,
      why: c.reason,
      who: "League",
    })),
    ...changelog.map((c) => ({ date: c.date, kind: c.change, what: c.what, why: c.why, who: "Build" })),
  ].sort((a, b) => b.date.localeCompare(a.date));
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Desk strategy league</title>
<meta name="description" content="The paper desk's strategy league, what it changed and why, and the research scout's latest leads.">
<style>
:root { color-scheme: dark; --bg:#0b0f17; --panel:#111827; --line:#1f2937; --text:#e5e7eb; --muted:#9ca3af; --pos:#22c55e; --neg:#ef4444; --entry:#60a5fa; --warn:#f59e0b; }
* { box-sizing: border-box; }
body { margin:0; background:var(--bg); color:var(--text); font:15px/1.5 Inter, system-ui, -apple-system, "Segoe UI", sans-serif; }
main { max-width:1000px; margin:0 auto; padding:24px 16px 48px; }
h1 { font-size:26px; margin:0 0 4px; } h2 { font-size:18px; margin:28px 0 10px; }
a { color:var(--entry); } .sub, .muted { color:var(--muted); }
.wrap { overflow-x:auto; border:1px solid var(--line); border-radius:12px; }
table { border-collapse:collapse; width:100%; min-width:720px; font-variant-numeric:tabular-nums; }
th, td { padding:8px 11px; text-align:left; border-bottom:1px solid var(--line); white-space:nowrap; }
th { background:var(--panel); color:var(--muted); font-size:13px; font-weight:600; }
td.num { text-align:right; } td.sym { font-weight:700; }
tr.champion td.sym { color:var(--pos); } tr.retired td { color:var(--muted); }
ul.log { list-style:none; padding:0; margin:0; }
ul.log li { background:var(--panel); border:1px solid var(--line); border-radius:10px; padding:10px 12px; margin-bottom:8px; }
.tag { font-size:12px; font-weight:600; padding:1px 8px; border-radius:999px; background:var(--line); margin-right:6px; }
.tag.added, .tag.promoted { color:var(--pos); } .tag.removed, .tag.retired, .tag.demoted { color:var(--warn); } .tag.changed { color:var(--entry); }
footer { color:var(--muted); font-size:13px; margin-top:28px; }
</style>
</head>
<body>
<main>
<p class="sub"><a href="index.html">← Paper journal</a> · <a href="lessons.html">Lessons learned</a></p>
<h1>Strategy league</h1>
<p class="sub">Every recipe competes on the same tests each week. Champions send the morning alerts; challengers are graded in shadow. A challenger is promoted only when it beats the champion on the newest ${table ? "months it was never tuned on" : "unseen months"} by a clear margin and holds up on reshuffled price histories. Paper only.</p>
${
  table
    ? `<p class="sub">Last run ${esc(table.at.slice(0, 16).replace("T", " "))} UTC on ${esc(table.from)} to ${esc(table.to)}; hold-out from ${esc(table.holdoutFrom)}. ${table.variantsEver} league variants tried so far (capped at 40).</p>
<div class="wrap"><table>
<thead><tr><th>Recipe</th><th>Status</th><th>Side</th><th>Hold-out R</th><th>Trades</th><th>Monte Carlo median</th><th>Runs positive</th><th>Forward R</th><th>Graded</th></tr></thead>
<tbody>
${rows.join("\n")}
</tbody></table></div>`
    : `<p class="muted">The league hasn't run yet. It runs on Saturdays.</p>`
}

<h2>Research scout</h2>
${
  scout?.leads.length
    ? `<p class="sub">New on ${esc(scout.at.slice(0, 10))}, for you to look at. Nothing is added to the desk unless you say so.</p><ul class="log">${scout.leads
        .map(
          (l) =>
            `<li><a href="${esc(l.url)}" rel="noopener">${esc(l.title)}</a> <span class="muted">(${esc(l.source)}, ${esc(l.note)})</span><br><span class="muted">${esc(l.summary)}</span></li>`,
        )
        .join("")}</ul>`
    : `<p class="muted">${scout ? "Nothing new on the last run." : "The scout hasn't run yet. It runs on Saturdays."}</p>`
}

<h2>Changelog</h2>
<ul class="log">
${events
  .map(
    (e) =>
      `<li><span class="tag ${esc(e.kind)}">${esc(e.kind)}</span><strong>${esc(e.what)}</strong> <span class="muted">${esc(e.date)} · ${e.who}</span><br>${esc(e.why)}</li>`,
  )
  .join("\n")}
</ul>
<footer><p>Not investment advice. The desk places no orders.</p></footer>
</main>
</body>
</html>
`;
}
