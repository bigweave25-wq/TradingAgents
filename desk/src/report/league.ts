import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { ScoutLead } from "../agents/scout.ts";
import { type Benchmark, benchText } from "../lab/benchmarks.ts";
import type { CouncilBoard, CouncilChange } from "../lab/council.ts";
import { type LabReport, MARKET_LABEL } from "../lab/lab.ts";
import type { LeagueChange, LeagueTable } from "../lab/league.ts";
import { SITE_NAV_CSS, siteNav } from "./siteNav.ts";

/**
 * A hand-written change to the desk: one file per change in desk/changelog/, named
 * <date>-<short-slug>.json, so pull requests built side by side never edit the same file.
 */
export interface CodeChange {
  date: string;
  change: "added" | "changed" | "removed";
  what: string;
  why: string;
}

export const CHANGELOG_DIR = join(import.meta.dirname, "..", "..", "changelog");

/** Every change, newest first (by date, then by file name within a day). */
export function loadChangelog(dir = CHANGELOG_DIR): CodeChange[] {
  return readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .sort()
    .reverse()
    .map((f) => JSON.parse(readFileSync(join(dir, f), "utf8")) as CodeChange)
    .sort((a, b) => b.date.localeCompare(a.date));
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
  /** The strategy lab's last run and the council it seated (lab/lab.ts, lab/council.ts). Optional. */
  lab?: LabReport | null;
  council?: CouncilBoard | null;
  councilChanges?: readonly CouncilChange[];
  /** Each graded alert beside a random same-sector stock, SPY and a trend rule (lab/benchmarks.ts). */
  yardsticks?: readonly Benchmark[];
}): string {
  const { table, changes, scout, changelog } = input;
  const lab = input.lab ?? null;
  const board = input.council ?? null;
  const order = { champion: 0, challenger: 1, retired: 2 } as const;
  const rows = table
    ? [...table.rows]
        .sort((a, b) => order[a.status] - order[b.status] || (b.holdout.avgR ?? -9) - (a.holdout.avgR ?? -9))
        .map(
          (x) =>
            `<tr class="${x.status}"><td class="sym">${esc(x.name)}</td><td>${x.status}</td><td>${x.side}</td><td class="num"${x.holdout.tooGood ? ` title="looks too good to trust: ${esc(x.holdout.tooGood)}"` : ""}>${r(x.holdout.avgR)}${x.holdout.tooGood ? " (too good?)" : ""}</td><td class="num">${x.holdout.trades}</td><td class="num">${r(x.mc.medianAvgR)}</td><td class="num">${pct(x.mc.positiveShare)}</td><td class="num">${r(x.forward.avgR)}</td><td class="num">${x.forward.graded}</td></tr>`,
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
    ...(input.councilChanges ?? []).map((c) => ({
      date: c.at.slice(0, 10),
      kind: c.action === "joined" ? "added" : "retired",
      what: c.name,
      why: `${c.action}: ${c.reason}`,
      who: "Council",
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
${SITE_NAV_CSS}</style>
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

<h2>Strategy lab</h2>
${labSection(lab)}

<h2>Council</h2>
${councilSection(board)}

<h2>Yardsticks</h2>
${yardstickSection(input.yardsticks ?? [])}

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
${siteNav("league")}
</body>
</html>
`;
}

function labSection(lab: LabReport | null): string {
  if (!lab)
    return `<p class="muted">The lab hasn't run yet. It runs once a quarter (or on demand) and tests every rule in the strategy library, long and short, with harsh costs and a luck filter.</p>`;
  const top = [...lab.candidates]
    .sort((a, b) =>
      a.verdict === b.verdict
        ? (b.dsr ?? 0) - (a.dsr ?? 0) || (b.oos.avgR ?? -9) - (a.oos.avgR ?? -9)
        : a.verdict === "survivor"
          ? -1
          : 1,
    )
    .slice(0, 40);
  return `<p class="sub">Last run ${esc(lab.at.slice(0, 10))} on ${lab.markets.map((m) => `${esc(MARKET_LABEL[m.market])} (${m.symbols} symbols, out of sample from ${esc(m.testFrom)})`).join(", ")}. ${lab.candidates.length} tests; ${lab.trials} variants counted against luck; ${lab.survivors.length} survived every check. Graded by plain code only: no AI looks at the past.</p>
<div class="wrap"><table>
<thead><tr><th>Rule</th><th>Market</th><th>Kind</th><th>Out-of-sample trades</th><th>Avg R</th><th>Deflated Sharpe</th><th>Sharpe after haircut</th><th>SPY Sharpe</th><th>Monte Carlo</th><th>Verdict</th></tr></thead>
<tbody>
${top
  .map(
    (c) =>
      `<tr class="${c.verdict === "survivor" ? "champion" : "retired"}"><td class="sym">${esc(c.recipe.name)}</td><td>${esc(c.market)}</td><td>${c.kind}</td><td class="num">${c.oos.trades}</td><td class="num">${r(c.oos.avgR)}</td><td class="num">${pct(c.dsr)}</td><td class="num">${c.haircut ?? "-"}</td><td class="num">${c.spySharpe ?? "-"}</td><td class="num">${pct(c.mc)}</td><td>${esc(c.verdict === "survivor" ? "survived" : c.reason)}</td></tr>`,
  )
  .join("\n")}
</tbody></table></div>`;
}

function councilSection(b: CouncilBoard | null): string {
  if (!b) return `<p class="muted">Not seated yet: the lab's survivors (at most 10) become the council.</p>`;
  if (b.members.length === 0) return `<p class="muted">Empty: nothing has survived the lab yet.</p>`;
  return `<p class="sub">Paper, in shadow, since ${esc(b.formed.slice(0, 10))}. Members vote only in the market conditions they won in; a trade needs a plain majority of the members with a view, and at least two. Code sets the levels and the size. Council: ${b.council.graded} graded trades, ${r(b.council.avgR)} a trade, ${b.councilPct >= 0 ? "+" : ""}${b.councilPct}% of the account. SPY over the same days: ${b.spyPct === null ? "n/a" : `${b.spyPct >= 0 ? "+" : ""}${b.spyPct}%`}. Best single member trading alone: ${esc(b.bestSingle ?? "none graded yet")}.</p>
<div class="wrap"><table>
<thead><tr><th>Member</th><th>Market</th><th>Graded alone</th><th>Avg R</th><th>Total R</th><th>Below its best</th></tr></thead>
<tbody>
${b.members
  .map(
    (m) =>
      `<tr><td class="sym">${esc(m.name)}</td><td>${esc(m.market)}</td><td class="num">${m.graded}</td><td class="num">${r(m.avgR)}</td><td class="num">${m.totalR}R</td><td class="num">${m.drawdownR}R</td></tr>`,
  )
  .join("\n")}
</tbody></table></div>`;
}

/** Averages only: no symbols, prices or dates of single trades. */
function yardstickSection(rows: readonly Benchmark[]): string {
  const [head, ...lines] = benchText(rows).split("\n");
  if (!lines.length)
    return `<p class="muted">No graded alerts benchmarked yet. They are checked on Saturdays.</p>`;
  return `<p class="sub">${esc((head ?? "").replace(/^YARDSTICKS /, "").replace(/:$/, ""))}. Studies of AI trading agents found most of their gains were just the market, so each idea is held against plain alternatives.</p><ul class="log">${lines
    .map((l) => `<li>${esc(l.replace(/^- /, ""))}</li>`)
    .join("")}</ul>`;
}
