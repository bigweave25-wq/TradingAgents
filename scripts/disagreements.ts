import { existsSync, readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

/**
 * The disagreement log (AI_TEAM.md section 7). When Claude rejects one of Grok's weekly ideas, or the two
 * otherwise disagree, the disagreement is written down as a GitHub issue labeled `disagreement`: the topic,
 * both views, the evidence, how to tell later who was right, and the date to look again. When that date
 * has passed, the weekly overseer (Claude) looks at the results and records the outcome: the issue gets a
 * `right:grok`, `right:claude`, `right:both` or `right:neither` label and is closed. The scorecard of who
 * was right, by topic, is counted from these labels.
 *
 * Claude writes the entries as JSON in a read-only job; this script checks them strictly and is the only
 * thing that writes to GitHub, from a job that can write issues and nothing else. It runs from main and
 * treats the JSON as data: nothing in it is run. Uses Node's own modules only.
 */

export const LABEL = "disagreement";
export const TOPICS = ["strategy", "risk", "data", "code", "process"] as const;
export type Topic = (typeof TOPICS)[number];
export const VERDICTS = ["grok", "claude", "both", "neither"] as const;
export type Verdict = (typeof VERDICTS)[number];
/** At most this many new entries, and this many outcomes, from one weekly run. */
export const MAX_PER_RUN = 5;
export const MAX_TEXT = 600;
/** The check date must leave time for evidence to build up, and not so long that it is forgotten. */
export const MIN_DAYS = 7;
export const MAX_DAYS = 120;

export interface Entry {
  topic: Topic;
  title: string;
  grok: string;
  claude: string;
  evidence: string;
  check: string;
  due: string;
}

export interface Outcome {
  number: number;
  verdict: Verdict;
  why: string;
}

const isDay = (s: unknown): s is string =>
  typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(`${s}T00:00:00Z`));
const daysBetween = (from: string, to: string) =>
  Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);

/** Plain text only: no mentions that would ping people, no markup that breaks out of the issue layout. */
export function clean(text: string, max = MAX_TEXT): string {
  const flat = text
    .replace(/<!--|-->/g, "")
    .replace(/@/g, "@\u200b")
    .replace(/\s+/g, " ")
    .trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

function text(value: unknown, field: string, max = MAX_TEXT): string {
  if (typeof value !== "string" || !value.trim()) throw new Error(`${field} is missing`);
  return clean(value, max);
}

/** Checks Claude's new entries. Throws on anything malformed, so a bad file logs nothing at all. */
export function parseEntries(raw: string, today: string): Entry[] {
  const list: unknown = JSON.parse(raw);
  if (!Array.isArray(list)) throw new Error("expected a JSON array of disagreements");
  if (list.length > MAX_PER_RUN) throw new Error(`at most ${MAX_PER_RUN} disagreements per run`);
  return list.map((item, i) => {
    const e = (item ?? {}) as Record<string, unknown>;
    const at = `entry ${i + 1}`;
    if (!TOPICS.includes(e.topic as Topic))
      throw new Error(`${at}: topic must be one of ${TOPICS.join(", ")}`);
    if (!isDay(e.due)) throw new Error(`${at}: due must be a YYYY-MM-DD date`);
    const days = daysBetween(today, e.due);
    if (days < MIN_DAYS || days > MAX_DAYS)
      throw new Error(`${at}: due must be ${MIN_DAYS} to ${MAX_DAYS} days after ${today}`);
    return {
      topic: e.topic as Topic,
      title: text(e.title, `${at}: title`, 90),
      grok: text(e.grok, `${at}: grok`),
      claude: text(e.claude, `${at}: claude`),
      evidence: text(e.evidence, `${at}: evidence`),
      check: text(e.check, `${at}: check`),
      due: e.due,
    };
  });
}

/** Checks Claude's outcomes. Only issues on the given list (the log's own open, due issues) can be closed. */
export function parseOutcomes(raw: string, allowed: ReadonlySet<number>): Outcome[] {
  const list: unknown = JSON.parse(raw);
  if (!Array.isArray(list)) throw new Error("expected a JSON array of outcomes");
  if (list.length > MAX_PER_RUN) throw new Error(`at most ${MAX_PER_RUN} outcomes per run`);
  return list.map((item, i) => {
    const o = (item ?? {}) as Record<string, unknown>;
    const at = `outcome ${i + 1}`;
    if (typeof o.number !== "number" || !allowed.has(o.number))
      throw new Error(`${at}: #${String(o.number)} is not an open, due disagreement`);
    if (!VERDICTS.includes(o.verdict as Verdict))
      throw new Error(`${at}: verdict must be one of ${VERDICTS.join(", ")}`);
    return { number: o.number, verdict: o.verdict as Verdict, why: text(o.why, `${at}: why`) };
  });
}

export const marker = (e: Pick<Entry, "topic" | "due">) =>
  `<!-- disagreement topic:${e.topic} due:${e.due} -->`;

/** Reads the topic and check date back from an issue body the log wrote. */
export function readMarker(body: string): { topic: Topic; due: string } | undefined {
  const m = /<!-- disagreement topic:([a-z]+) due:(\d{4}-\d{2}-\d{2}) -->/.exec(body);
  if (!m || !TOPICS.includes(m[1] as Topic)) return undefined;
  return { topic: m[1] as Topic, due: m[2] as string };
}

export const issueTitle = (e: Entry) => `Disagreement (${e.topic}): ${e.title}`;

export function issueBody(e: Entry, source: string): string {
  return [
    marker(e),
    `**Topic:** ${e.topic} · **Look again on:** ${e.due} · **From:** ${source}`,
    "",
    `**Grok's view:** ${e.grok}`,
    "",
    `**Claude's view (decided):** ${e.claude}`,
    "",
    `**Evidence so far:** ${e.evidence}`,
    "",
    `**How to tell who was right:** ${e.check}`,
    "",
    "_Claude leads and decides; Grok advises (AI_TEAM.md). On the date above, the weekly overseer checks the results and closes this with a `right:` label. Ryan can add a comment or the label at any time._",
  ].join("\n");
}

export const outcomeComment = (o: Outcome) =>
  `## Outcome: ${o.verdict === "both" || o.verdict === "neither" ? `${o.verdict} right` : `${o.verdict === "grok" ? "Grok" : "Claude"} was right`}\n\n${o.why}\n\n_Recorded by the weekly overseer (Claude). Ryan can change the label if he sees it differently._`;

const LABELS: Record<string, string> = {
  [LABEL]: "6e7781",
  "right:grok": "0e8a16",
  "right:claude": "1d76db",
  "right:both": "c5def5",
  "right:neither": "d4c5f9",
};

async function gh(
  path: string,
  init: { method?: string; body?: unknown; okIfExists?: boolean } = {},
): Promise<Response> {
  const res = await fetch(
    `${process.env.GITHUB_API_URL || "https://api.github.com"}/repos/${process.env.REPO}/${path}`,
    {
      method: init.method ?? "GET",
      headers: {
        Authorization: `Bearer ${process.env.GH_TOKEN}`,
        Accept: "application/vnd.github+json",
        "Content-Type": "application/json",
      },
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
    },
  );
  if (!res.ok && !(init.okIfExists && res.status === 422))
    throw new Error(`GitHub ${init.method ?? "GET"} ${path}: ${res.status}`);
  return res;
}

interface Issue {
  number: number;
  title: string;
  body: string | null;
  user: { login: string };
}

/** The log's own open issues: anyone can open an issue on a public repository, so only the bot's count. */
async function openIssues(): Promise<Issue[]> {
  const res = await gh(`issues?labels=${LABEL}&state=open&per_page=100`);
  return ((await res.json()) as Issue[]).filter((i) => i.user.login === "github-actions[bot]");
}

export function dueList(issues: readonly Issue[], today: string): Issue[] {
  return issues.filter((i) => {
    const m = readMarker(i.body ?? "");
    return m !== undefined && m.due <= today;
  });
}

async function main(): Promise<number> {
  const [cmd] = process.argv.slice(2);
  const today = new Date().toISOString().slice(0, 10);
  if (cmd === "due") {
    // For Claude to read: open disagreements whose date has come, with their views.
    const due = dueList(await openIssues(), today);
    if (!due.length) {
      console.log("No disagreements are due for an outcome this week.");
      return 0;
    }
    for (const i of due) console.log(`### #${i.number}: ${i.title}\n\n${i.body ?? ""}\n`);
    return 0;
  }
  if (cmd === "log") {
    for (const [name, color] of Object.entries(LABELS))
      await gh("labels", { method: "POST", body: { name, color }, okIfExists: true });
    const entriesFile = process.env.ENTRIES_FILE;
    if (entriesFile && existsSync(entriesFile)) {
      const source = process.env.SOURCE || "the weekly overseer";
      for (const e of parseEntries(readFileSync(entriesFile, "utf8"), today)) {
        const res = await gh("issues", {
          method: "POST",
          body: { title: issueTitle(e), body: issueBody(e, source), labels: [LABEL] },
        });
        console.log(`logged #${((await res.json()) as Issue).number}: ${e.title}`);
      }
    }
    const outcomesFile = process.env.OUTCOMES_FILE;
    if (outcomesFile && existsSync(outcomesFile)) {
      const allowed = new Set(dueList(await openIssues(), today).map((i) => i.number));
      for (const o of parseOutcomes(readFileSync(outcomesFile, "utf8"), allowed)) {
        await gh(`issues/${o.number}/comments`, { method: "POST", body: { body: outcomeComment(o) } });
        await gh(`issues/${o.number}/labels`, { method: "POST", body: { labels: [`right:${o.verdict}`] } });
        await gh(`issues/${o.number}`, {
          method: "PATCH",
          body: { state: "closed", state_reason: "completed" },
        });
        console.log(`closed #${o.number}: right:${o.verdict}`);
      }
    }
    return 0;
  }
  console.error(
    "usage: disagreements.ts due | log   (env: REPO, GH_TOKEN, ENTRIES_FILE, OUTCOMES_FILE, SOURCE)",
  );
  return 1;
}

// Run only when started directly, so the tests can import the pieces above.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  process.exitCode = await main();
