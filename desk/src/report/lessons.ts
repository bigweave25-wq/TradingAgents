import { readFileSync } from "node:fs";
import { join } from "node:path";
import { entryLine, type LearningEntry } from "./learningLog.ts";
import { SITE_NAV_CSS, siteNav } from "./siteNav.ts";

/**
 * The lessons page: what has gone wrong for other trading bots and backtests, and what this desk does
 * about each one. The lessons live in desk/lessons.json. Sources were read in December 2026; "seen in search" means only the search summary
 * was read, not the page itself.
 */

export interface Source {
  title: string;
  url: string;
  seenInSearchOnly?: boolean;
}

export interface Lesson {
  title: string;
  problem: string;
  /** What the desk does about it. */
  here: string;
  status: "built" | "in place" | "not fixed";
  sources: Source[];
}

/** The lessons, kept as data in desk/lessons.json so this code names no broker (see the guard test). */
export function loadLessons(path = join(import.meta.dirname, "..", "..", "lessons.json")): Lesson[] {
  return JSON.parse(readFileSync(path, "utf8")) as Lesson[];
}

const esc = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

const LABEL: Record<Lesson["status"], string> = {
  built: "Built",
  "in place": "Already in place",
  "not fixed": "Not fixed",
};

/** Most learning-log entries the page lists, newest first. */
export const PAGE_ENTRIES = 40;

/**
 * The lessons page, in the dashboard's look: what went wrong for others, and then, from the learning log,
 * what the desk has learned from its own graded ideas (strategy names and R only, no tickers).
 */
export function lessonsHtml(
  lessons: readonly Lesson[] = loadLessons(),
  log: readonly LearningEntry[] = [],
): string {
  const own = log.slice(-PAGE_ENTRIES).reverse();
  const ownCard = `<section class="card" id="own">
<h2>From its own record</h2>
<p class="muted">Every call the desk's learning loop made: benches and returns, probation, the league's promotions and retirements, the Doctor's diagnoses and the forward tests. Newest first. Paper only.</p>
${own.length ? `<ul class="log">${own.map((e) => `<li>${esc(entryLine(e))}</li>`).join("")}</ul>` : '<p class="muted">Nothing yet: the first calls come once strategies have enough graded ideas.</p>'}
</section>`;
  const cards = lessons
    .map(
      (l) => `<section class="card">
<h2>${esc(l.title)} <span class="status ${l.status.replace(" ", "-")}">${LABEL[l.status]}</span></h2>
<p><strong>What goes wrong:</strong> ${esc(l.problem)}</p>
<p><strong>Here:</strong> ${esc(l.here)}</p>
<ul class="src">${l.sources
        .map(
          (s) =>
            `<li><a href="${esc(s.url)}" rel="noopener">${esc(s.title)}</a>${s.seenInSearchOnly ? ' <span class="muted">(seen in search)</span>' : ""}</li>`,
        )
        .join("")}</ul>
</section>`,
    )
    .join("\n");
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Desk lessons learned</title>
<meta name="description" content="What has gone wrong for other trading bots and backtests, and what this paper desk does about each one.">
<style>
:root { color-scheme: dark; --bg:#0b0f17; --panel:#111827; --line:#1f2937; --text:#e5e7eb; --muted:#9ca3af; --pos:#22c55e; --warn:#f59e0b; --entry:#60a5fa; }
* { box-sizing: border-box; }
body { margin:0; background:var(--bg); color:var(--text); font:15px/1.55 Inter, system-ui, -apple-system, "Segoe UI", sans-serif; }
main { max-width:860px; margin:0 auto; padding:24px 16px 48px; }
h1 { font-size:26px; margin:0 0 4px; }
h2 { font-size:17px; margin:0 0 8px; }
a { color:var(--entry); }
.sub, .muted { color:var(--muted); }
.card { background:var(--panel); border:1px solid var(--line); border-radius:12px; padding:16px; margin-top:14px; }
.card p { margin:6px 0; }
.status { font-size:12px; font-weight:600; padding:2px 9px; border-radius:999px; vertical-align:middle; margin-left:6px; white-space:nowrap; }
.status.built { background:rgba(34,197,94,.18); color:var(--pos); }
.status.in-place { background:rgba(96,165,250,.18); color:var(--entry); }
.status.not-fixed { background:rgba(245,158,11,.18); color:var(--warn); }
.src { margin:8px 0 0; padding-left:18px; font-size:14px; }
.log { margin:8px 0 0; padding-left:18px; font-size:14px; }
.log li { margin:4px 0; }
footer { color:var(--muted); font-size:13px; margin-top:28px; }
${SITE_NAV_CSS}</style>
</head>
<body>
<main>
<p class="sub"><a href="index.html">← Paper journal</a></p>
<h1>Lessons learned</h1>
<p class="sub">What has gone wrong for other trading bots and backtests, from research papers, GitHub projects and trader forums, and what this desk does about each. Paper only: the desk places no orders.</p>
${ownCard}
${cards}
<footer><p>"Seen in search" means only the search summary was read, not the full page. Not investment advice.</p></footer>
</main>
${siteNav("lessons")}
</body>
</html>
`;
}
