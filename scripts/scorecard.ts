import { pathToFileURL } from "node:url";
import { LABEL, readMarker, TOPICS, type Topic, VERDICTS, type Verdict } from "./disagreements.ts";

/**
 * The scorecard of who was right (AI_TEAM.md section 7), counted from the disagreement log: every closed
 * `disagreement` issue the log wrote that carries a `right:` label. For each topic it counts how often
 * Grok was right, Claude was right, both or neither, and how much weight each should get on that topic.
 *
 * The weight counts only the disagreements one side won (both and neither tell nothing about who is
 * better), with one win added to each side, so a single result can't swing it: 0.50 means no lean.
 * Under MIN_DECIDED such results a topic shows no lean at all. Reporting only: nothing here changes
 * a setting; both AIs and Ryan read it each week.
 *
 * Run by grok-weekly.yml (it goes into Grok's prompt and at the foot of the weekly issue) and by
 * overseer.yml (Claude reads it). Uses Node's own modules only.
 */

export const MIN_DECIDED = 5;

export interface Closed {
  topic: Topic;
  verdict: Verdict;
}

export interface Row {
  topic: Topic;
  grok: number;
  claude: number;
  both: number;
  neither: number;
  /** Grok's weight on this topic; Claude's is 1 minus it. */
  grokWeight: number;
  /** Results one side won: what the weight is built from. */
  decided: number;
}

interface Issue {
  number: number;
  body: string | null;
  state: string;
  user: { login: string };
  labels: { name: string }[];
}

/** Reads a closed log issue into its topic and verdict; anything else (open, a stranger's, unlabeled) is skipped. */
export function toClosed(issue: Issue): Closed | undefined {
  if (issue.state !== "closed" || issue.user.login !== "github-actions[bot]") return undefined;
  const marker = readMarker(issue.body ?? "");
  const verdicts = issue.labels
    .map((l) => l.name.replace(/^right:/, ""))
    .filter((v): v is Verdict => VERDICTS.includes(v as Verdict));
  // A label changed by hand can leave two: only a single, clear verdict counts.
  if (!marker || verdicts.length !== 1) return undefined;
  return { topic: marker.topic, verdict: verdicts[0] as Verdict };
}

export function tally(closed: readonly Closed[]): Row[] {
  return TOPICS.map((topic) => {
    const mine = closed.filter((c) => c.topic === topic);
    const count = (v: Verdict) => mine.filter((c) => c.verdict === v).length;
    const grok = count("grok");
    const claude = count("claude");
    return {
      topic,
      grok,
      claude,
      both: count("both"),
      neither: count("neither"),
      grokWeight: (grok + 1) / (grok + claude + 2),
      decided: grok + claude,
    };
  });
}

export function lean(row: Row): string {
  if (row.decided < MIN_DECIDED) return `too few to lean (${row.decided} of ${MIN_DECIDED} needed)`;
  if (Math.abs(row.grokWeight - 0.5) < 0.1) return "even";
  return row.grokWeight > 0.5
    ? `lean toward Grok (weight ${row.grokWeight.toFixed(2)})`
    : `lean toward Claude (weight ${(1 - row.grokWeight).toFixed(2)})`;
}

export function render(rows: readonly Row[], open: number): string {
  const total = rows.reduce((n, r) => n + r.grok + r.claude + r.both + r.neither, 0);
  const lines = [
    "## Scorecard: who was right when Claude and Grok disagreed",
    "",
    total
      ? `${total} disagreement${total === 1 ? "" : "s"} settled, ${open} still open.`
      : `No disagreements settled yet (${open} open). The scorecard fills in as their check dates come.`,
    "",
    "| Topic | Grok right | Claude right | Both | Neither | Weight |",
    "| --- | --- | --- | --- | --- | --- |",
    ...rows.map((r) => `| ${r.topic} | ${r.grok} | ${r.claude} | ${r.both} | ${r.neither} | ${lean(r)} |`),
    "",
    `_Counted from the closed \`${LABEL}\` issues. A weight needs at least ${MIN_DECIDED} results one side won. Claude still decides (AI_TEAM.md); the weight says whose view to take more seriously on that topic._`,
  ];
  return lines.join("\n");
}

async function logIssues(): Promise<Issue[]> {
  const base = process.env.GITHUB_API_URL || "https://api.github.com";
  const all: Issue[] = [];
  for (let page = 1; page <= 10; page++) {
    const res = await fetch(
      `${base}/repos/${process.env.REPO}/issues?labels=${LABEL}&state=all&per_page=100&page=${page}`,
      { headers: { Authorization: `Bearer ${process.env.GH_TOKEN}`, Accept: "application/vnd.github+json" } },
    );
    if (!res.ok) throw new Error(`GitHub issues: ${res.status}`);
    const batch = (await res.json()) as Issue[];
    all.push(...batch);
    if (batch.length < 100) break;
  }
  return all;
}

async function main(): Promise<number> {
  const issues = await logIssues();
  const closed = issues.map(toClosed).filter((c): c is Closed => c !== undefined);
  const open = issues.filter((i) => i.state === "open" && i.user.login === "github-actions[bot]").length;
  console.log(render(tally(closed), open));
  return 0;
}

// Run only when started directly, so the tests can import the pieces above.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  process.exitCode = await main();
