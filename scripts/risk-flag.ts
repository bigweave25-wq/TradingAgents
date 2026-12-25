import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";

/**
 * Names every limit, setting and timer that a pull request changes, in one comment on it (AI_TEAM.md section 4).
 * It blocks nothing and judges nothing: only the owner merges.
 *
 * Run by .github/workflows/risk-flag.yml, always from main's copy, never the pull request's, so a pull request
 * can't switch off its own warning. The pull request's files are only read as text. It can't see a number
 * written inside a function, or a new one in a code file that was already there, so no comment doesn't prove
 * that a change is harmless. Uses Node's own modules only, so the job installs nothing.
 *
 *   node scripts/risk-flag.ts BASE HEAD           prints the comment, or that there is none
 *   node scripts/risk-flag.ts BASE HEAD --post 7  also writes it on pull request 7
 */

export const SETTINGS = /^desk\/(?:config|broker)\/[^/]+\.json$/;
export const CODE =
  /^(?:desk\/(?:src|broker\/ibkr_bridge|quant|intraday|research)|scripts)\/(?!(?:.*\/)?tests?\/).+\.(?:ts|py)$/;
/** Files that hold a limit in place, and what each one does. */
export const GUARDS: Readonly<Record<string, string>> = {
  "desk/test/limits.test.ts": "which holds every limit at its number",
  "desk/broker/tests/test_limits.py": "which holds the broker bridge's limits at their numbers",
  "desk/test/guard.test.ts": "which keeps the desk on paper",
  "desk/test/aiCannotDecide.test.ts": "which keeps the AI from deciding",
  ".claude/settings.json": "which blocks the order tools",
  "scripts/gate.ts": "which checks every push",
  "scripts/risk-flag.ts": "which writes this warning",
  "AI_TEAM.md": "which holds the written rules",
};
export const MARKER = "<!-- risk-flag -->";
/** Lines in one comment. The rest are counted. */
export const MAX_LINES = 40;
/** Values shown for one new file. The rest are counted. */
export const LISTED = 8;

/** One file of a pull request: its text before and after, null where there is no file. */
export interface Changed {
  path: string;
  before: string | null;
  after: string | null;
}

/** A value as short, plain code, so nothing in it can act as a link, a mention or formatting. */
export function show(value: unknown): string {
  const text = (typeof value === "string" ? value : (JSON.stringify(value) ?? ""))
    .replace(/\s+/g, " ")
    .replaceAll("`", "'");
  return `\`${text.length <= 80 ? text : `${text.slice(0, 77)}...`}\``;
}

/** Every value in a settings file by its dotted name, as JSON. A list counts as one value. */
export function settings(text: string): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (value: unknown, name: string) => {
    if (typeof value === "object" && value !== null && !Array.isArray(value))
      for (const [k, v] of Object.entries(value)) walk(v, name ? `${name}.${k}` : k);
    else out.set(name, JSON.stringify(value));
  };
  walk(JSON.parse(text), "");
  return out;
}

/** Code without its comments, keeping text in quotes as it is. */
function withoutComments(code: string, python: boolean): string {
  const quoted = String.raw`"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'`;
  const pattern = python
    ? `${quoted}|#[^\\n]*`
    : `${quoted}|\`(?:\\\\.|[^\`\\\\])*\`|//[^\\n]*|/\\*[\\s\\S]*?\\*/`;
  return code.replace(new RegExp(pattern, "g"), (m) => (/^(#|\/\/|\/\*)/.test(m) ? "" : m));
}

/** A number or a switch, also a number written as text, but not digits in the middle of a word. */
const HAS_NUMBER = /(?<![\w"'`.-])-?\d|["'`]-?[\d_.]+["'`]|\b(?:true|false|True|False)\b/;

/**
 * Every number or switch that the code keeps under a NAME IN CAPITALS, in TypeScript or Python. An object gives
 * one entry for each of its numbers, and one for the rest of it. A name set twice keeps both values.
 */
export function constants(text: string, python: boolean): Map<string, string> {
  const out = new Map<string, string>();
  const add = (name: string, value: string) =>
    out.set(name, out.has(name) ? `${out.get(name)} then ${value}` : value);
  const start = python
    ? /^([A-Z][A-Z0-9_]*(?:, [A-Z][A-Z0-9_]*)*)(?:\s*:[^=]+)?\s*[-+*/]?=(?!=)\s*/
    : /^(?:export )?(?:const|let) ([A-Z][A-Z0-9_]*)(?:\s*:.+?)?\s*=(?![=>])\s*/;
  const lines = withoutComments(text, python).split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    const m = start.exec(line);
    if (!m) continue;
    let value = line.slice(m[0].length);
    // The rest of the statement is indented, blank, or closes what the first line opened.
    while (i + 1 < lines.length && /^(?:\s|[)\]}]|$)/.test(lines[i + 1] ?? "")) value += `\n${lines[++i]}`;
    value = value.trim().replace(/;$/, "").replace(/\s+/g, " ");
    const name = m[1] as string;
    if (!HAS_NUMBER.test(value)) continue;
    if (!value.startsWith("{")) {
      add(name, value);
      continue;
    }
    const rest = value.replace(
      /["']?([\w.-]+)["']?: (-?\d[\d_.e]*(?: [*/+-] \d[\d_.e]*)*|true|false|True|False)(?=\s*[,}])/g,
      (_, key: string, v: string) => {
        add(`${name}.${key}`, v);
        return key;
      },
    );
    if (HAS_NUMBER.test(rest)) add(`${name} (the rest)`, rest);
  }
  return out;
}

/** The timers of a workflow file. A line that is commented out is no timer. */
export function timers(text: string): Set<string> {
  return new Set(
    [...text.matchAll(/^\s*-\s*cron:\s*["']?([^"'#\n]+?)["']?\s*(?:#.*)?$/gm)].map((m) => m[1] as string),
  );
}

/** The rest of a workflow file. A timer that is commented out is left out too: it is named as removed. */
const besidesTimers = (text: string) => text.replace(/^\s*(?:#\s*)?-\s*cron:.*\n?/gm, "");

type Read = (text: string) => Map<string, string>;

/** One line for a new file, with the first few of the limits or settings it brings. */
function arrives(f: Changed, read: Read): string[] {
  let held: string[];
  try {
    held = [...read(f.after ?? "")].map(([name, value]) => show(`${name} = ${value}`));
  } catch {
    return [`**Can't be read:** ${show(f.path)}, a new file that may hold limits or settings`];
  }
  if (!held.length) return [];
  const more = held.length > LISTED ? ` and ${held.length - LISTED} more` : "";
  return [`**New file:** ${show(f.path)}, with ${held.slice(0, LISTED).join(", ")}${more}`];
}

function differ(kind: string, f: Changed, read: Read): string[] {
  const holds = "which holds limits or settings";
  if (f.before === null) return [];
  if (f.after === null) return [`**File removed:** ${show(f.path)}, ${holds}`];
  let old: Map<string, string>;
  let now: Map<string, string>;
  try {
    old = read(f.before);
    now = read(f.after);
  } catch {
    return [`**Can't be read:** ${show(f.path)}, ${holds}`];
  }
  const out: string[] = [];
  for (const [name, was] of old) {
    const is = now.get(name);
    if (is === was) continue;
    const where = `**${kind}:** ${show(name)} in ${show(f.path)}`;
    if (is === undefined) out.push(`${where}, ${show(was)} → removed`);
    else if (show(was) === show(is)) out.push(`${where}, changed, too long to show here`);
    else out.push(`${where}, ${show(was)} → ${show(is)}`);
  }
  if (kind === "Setting")
    for (const [name, is] of now)
      if (!old.has(name)) out.push(`**New setting:** ${show(name)} in ${show(f.path)}, ${show(is)}`);
  return out;
}

/** One line for each limit, setting, timer or safety check that these files change. */
export function findings(files: readonly Changed[]): string[] {
  const out: string[] = [];
  const arrived: string[] = [];
  for (const f of files) {
    const inCode: Read = (text) => constants(text, f.path.endsWith(".py"));
    const read = SETTINGS.test(f.path) ? settings : CODE.test(f.path) ? inCode : null;
    if (read && f.before === null) arrived.push(...arrives(f, read));
    else if (read) out.push(...differ(read === settings ? "Setting" : "Number in the code", f, read));
    else if (/^\.github\/workflows\/[^/]+\.ya?ml$/.test(f.path)) {
      const old = timers(f.before ?? "");
      const now = timers(f.after ?? "");
      const gone = [...old].filter((t) => !now.has(t));
      const added = [...now].filter((t) => !old.has(t));
      for (const t of gone) out.push(`**Timer removed:** ${show(t)} in ${show(f.path)}`);
      for (const t of added) out.push(`**Timer added:** ${show(t)} in ${show(f.path)} (times are UTC)`);
      if (!gone.length && !added.length)
        out.push(`**Automatic job changed:** ${show(f.path)}, with the same timers`);
      else if (f.before && f.after && besidesTimers(f.before) !== besidesTimers(f.after))
        out.push(`**Automatic job changed:** ${show(f.path)}, in more than its timers`);
    }
    const guard = Object.hasOwn(GUARDS, f.path) ? GUARDS[f.path] : undefined;
    if (guard) out.push(`**Safety check changed:** ${show(f.path)}, ${guard}`);
  }
  return [...out, ...arrived]; // New files last, so a long list of them can't push a change out of the comment.
}

/** The comment for these findings, or "" when there are none. */
export function comment(found: readonly string[]): string {
  if (!found.length) return "";
  return [
    MARKER,
    "**This pull request changes or adds something that controls risk or timing.**",
    "",
    ...found.slice(0, MAX_LINES).map((line) => `- ${line}`),
    ...(found.length > MAX_LINES ? [`- and ${found.length - MAX_LINES} more`] : []),
    "",
    "This isn't an error. Merge only if you meant these.",
  ].join("\n");
}

const run = (command: string, args: string[], input?: string) =>
  execFileSync(command, args, { encoding: "utf8", maxBuffer: 256 * 1024 * 1024, input });

/** The files that matter here, as they were where the pull request left main, and as they are now. */
export function changed(base: string, head: string): Changed[] {
  const from = run("git", ["merge-base", base, head]).trim();
  const at = (commit: string, path: string) =>
    run("git", ["ls-tree", "--name-only", commit, "--", path]).trim()
      ? run("git", ["show", `${commit}:${path}`])
      : null;
  return run("git", ["diff", "--name-only", "--no-renames", "-z", from, head])
    .split("\0")
    .filter(
      (p) =>
        SETTINGS.test(p) || Object.hasOwn(GUARDS, p) || CODE.test(p) || p.startsWith(".github/workflows/"),
    )
    .map((path) => ({ path, before: at(from, path), after: at(head, path) }));
}

/** Keeps one comment on the pull request up to date. Writes none when there was never anything to name. */
function post(repo: string, pr: string, text: string): void {
  const pages = JSON.parse(
    run("gh", ["api", "--paginate", "--slurp", `repos/${repo}/issues/${pr}/comments?per_page=100`]),
  ) as { id: number; body: string; user: { login: string } }[][];
  const mine = pages.flat().find((c) => c.user.login === "github-actions[bot]" && c.body.startsWith(MARKER));
  if (!text && !mine) return;
  const body = text || `${MARKER}\nThis pull request no longer changes a named limit, setting or timer.`;
  const where = mine
    ? ["-X", "PATCH", `repos/${repo}/issues/comments/${mine.id}`]
    : ["-X", "POST", `repos/${repo}/issues/${pr}/comments`];
  run("gh", ["api", ...where, "--input", "-"], JSON.stringify({ body }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [base = "", head = "", flag, pr = ""] = process.argv.slice(2);
  const text = comment(findings(changed(base, head)));
  console.log(text || "No named limit, setting or timer changes here.");
  if (flag === "--post") post(process.env.REPO ?? "", pr, text);
}
