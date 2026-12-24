import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

/**
 * The daily AI cap (AI_TEAM.md section 2): $50 a day for TradingAgents, all its AI workflows together,
 * by UTC day. It is TradingAgents' half of a $100-a-day combined cap shared 50/50 with betting-desk:
 * $50 a day here + $50 a day in betting-desk = $100 a day in all.
 *
 * Every AI workflow checks here before it calls an AI and records what it spent after. The log is one
 * small JSON file per run on the `ai-spend` branch (no workflow runs on a push there), so two runs at
 * once never write the same file. The desk's AI seats keep their own $20-a-day cap in the desk's
 * ledger; here the desk always counts as its full $20, so the other workflows can never use the desk's
 * share and the total stays under $50 even on the desk's busiest day.
 *
 * When a run would pass the cap it skips its AI call, and the first such run of the day sends one
 * Telegram alert. When the log can't be read the run is paused too: not knowing what was spent is never
 * taken as nothing spent. The next UTC day starts at $0. Two runs checking at the same moment could each pass
 * and together go over by at most one run's maximum (a few cents for a Grok review, $3 for the overseer).
 *
 *   node scripts/ai-spend.ts check  --workflow grok-review --need 0.25
 *   node scripts/ai-spend.ts record --workflow grok-review --usd 0.0412 [--kind actual|max]
 *
 * Needs GH_TOKEN with contents: write, GITHUB_REPOSITORY and GITHUB_RUN_ID. The alert needs
 * TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID; without them it only warns in the run log.
 */

/** TradingAgents' half of the $100-a-day cap shared with betting-desk ($50 here + $50 there). */
export const DAILY_CAP_USD = 50;
/** The desk's own daily AI cap (desk/src/agents/seats.ts), counted in full every day. */
export const DESK_RESERVE_USD = 20;
export const BRANCH = "ai-spend";

export interface Entry {
  workflow: string;
  run: string;
  usd: number;
  /** "actual": the provider's own figure. "max": the run's cap, when the real cost isn't reported. */
  kind: "actual" | "max";
  at: string;
}

export const dayOf = (d: Date) => d.toISOString().slice(0, 10);

/** Today's entries from the log folder for one day. Unreadable files are skipped, never fatal. */
export function readDay(dir: string): Entry[] {
  if (!existsSync(dir)) return [];
  const out: Entry[] = [];
  for (const f of readdirSync(dir).filter((n) => n.endsWith(".json")))
    try {
      const e = JSON.parse(readFileSync(join(dir, f), "utf8")) as Entry;
      if (typeof e.usd === "number" && Number.isFinite(e.usd) && e.usd >= 0) out.push(e);
    } catch {
      // A broken file counts as nothing rather than stopping every AI workflow.
    }
  return out;
}

export interface Verdict {
  allowed: boolean;
  spent: number;
  total: number;
  message: string;
}

/** May a run that could spend `need` dollars go ahead today? */
export function decide(entries: readonly Entry[], need: number, cap = DAILY_CAP_USD): Verdict {
  const spent = entries.reduce((s, e) => s + e.usd, 0);
  const total = spent + DESK_RESERVE_USD + need;
  const allowed = total <= cap;
  const money = (x: number) => `$${x.toFixed(2)}`;
  const message = allowed
    ? `AI spend today: ${money(spent)} by the workflows + ${money(DESK_RESERVE_USD)} kept for the desk; this run may add up to ${money(need)} (cap ${money(cap)}).`
    : `Daily AI cap reached: ${money(spent)} spent by the workflows + ${money(DESK_RESERVE_USD)} kept for the desk + up to ${money(need)} for this run would pass ${money(cap)}. AI workflows are paused until midnight UTC; the desk keeps its own $20.`;
  return { allowed, spent, total, message };
}

export const alertText = (v: Verdict, workflow: string) =>
  `AI CAP: ${workflow} was paused. ${v.message} To change the cap, edit DAILY_CAP_USD in scripts/ai-spend.ts (AI_TEAM.md section 2).`;

// --- git and Telegram: used by the workflows, not the tests ---------------------------------------

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

/** git's own exit code when `ls-remote --exit-code` reached the remote and found no such branch. */
const NO_SUCH_BRANCH = 2;

/** Whether the log branch exists. Throws when the remote can't be asked, after three tries. */
function branchExists(dir: string): boolean {
  for (let attempt = 1; ; attempt++) {
    try {
      git(dir, "ls-remote", "--exit-code", "--heads", "origin", BRANCH);
      return true;
    } catch (error) {
      if ((error as { status?: number | null }).status === NO_SUCH_BRANCH) return false;
      if (attempt >= 3) throw new Error("could not reach the ai-spend log after 3 tries");
    }
  }
}

/**
 * A fresh clone of the log branch, authenticated by header, not in the URL. A new empty log only when the
 * branch really doesn't exist yet; a download that fails throws instead of looking like a day at $0.
 */
function openLog(): string {
  const token = process.env.GH_TOKEN ?? "";
  const repo = process.env.GITHUB_REPOSITORY ?? "";
  const dir = join(process.env.RUNNER_TEMP ?? "/tmp", "ai-spend-log");
  const auth = `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`;
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q");
  git(dir, "config", "http.https://github.com/.extraheader", auth);
  git(dir, "config", "user.name", "github-actions[bot]");
  git(dir, "config", "user.email", "41898282+github-actions[bot]@users.noreply.github.com");
  try {
    // AI_SPEND_REMOTE: a local repository for trying the script out; the workflows never set it.
    git(dir, "remote", "add", "origin", process.env.AI_SPEND_REMOTE ?? `https://github.com/${repo}.git`);
  } catch {
    // Already added by an earlier call in this run.
  }
  if (branchExists(dir)) {
    git(dir, "fetch", "-q", "--depth", "1", "origin", BRANCH);
    git(dir, "checkout", "-q", "-B", BRANCH, "FETCH_HEAD");
  } else git(dir, "checkout", "-q", "--orphan", BRANCH);
  return dir;
}

/** Adds one file and pushes, retrying when another run pushed first. */
function save(dir: string, path: string, body: string, message: string): void {
  for (let attempt = 1; attempt <= 5; attempt++) {
    mkdirSync(join(dir, path, ".."), { recursive: true });
    writeFileSync(join(dir, path), body);
    git(dir, "add", path);
    git(dir, "commit", "-q", "-m", message);
    try {
      git(dir, "push", "-q", "origin", `HEAD:${BRANCH}`);
      return;
    } catch {
      git(dir, "fetch", "-q", "--depth", "1", "origin", BRANCH);
      git(dir, "reset", "-q", "--hard", "FETCH_HEAD");
    }
  }
  throw new Error("could not save to the ai-spend branch after 5 tries");
}

async function telegram(text: string): Promise<boolean> {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chat = process.env.TELEGRAM_CHAT_ID;
  if (!token || !chat) return false;
  const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chat_id: chat, text }),
    signal: AbortSignal.timeout(30_000),
  });
  return res.ok;
}

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : undefined;
}

function output(lines: Record<string, string>): void {
  const text = Object.entries(lines)
    .map(([k, v]) => `${k}=${v}`)
    .join("\n");
  console.log(text);
  if (process.env.GITHUB_OUTPUT) writeFileSync(process.env.GITHUB_OUTPUT, `${text}\n`, { flag: "a" });
}

async function main(): Promise<number> {
  const command = process.argv[2];
  const workflow = arg("workflow") ?? "unknown";
  const run = `${process.env.GITHUB_RUN_ID ?? "local"}-${process.env.GITHUB_RUN_ATTEMPT ?? "1"}`;
  const today = dayOf(new Date());
  let dir: string;
  try {
    dir = openLog();
  } catch (error) {
    if (command !== "check") throw error;
    // Unknown spending pauses the AI call; the workflow itself goes on without it.
    output({ allowed: "no" });
    console.log(
      `::warning::The AI spend log could not be read, so ${workflow} skips its AI call this time (${(error as Error).message.split("\n")[0]}).`,
    );
    return 0;
  }
  const dayDir = join(dir, "days", today);

  if (command === "check") {
    const need = Number(arg("need") ?? "0");
    const v = decide(readDay(dayDir), need);
    output({ allowed: v.allowed ? "yes" : "no" });
    console.log(v.message);
    if (v.allowed) return 0;
    console.log(`::warning::${v.message}`);
    if (!existsSync(join(dayDir, "alerted"))) {
      const sent = await telegram(alertText(v, workflow)).catch(() => false);
      if (!sent)
        console.log(
          "::warning::The cap alert did not reach Telegram (no bot token or chat ID, or the send failed).",
        );
      save(
        dir,
        `days/${today}/alerted`,
        `${new Date().toISOString()} ${workflow}\n`,
        `AI cap reached ${today}`,
      );
    }
    return 0;
  }

  if (command === "record") {
    const usd = Number(arg("usd"));
    if (!Number.isFinite(usd) || usd < 0) {
      console.log(`::warning::No cost to record for ${workflow} (got "${arg("usd")}").`);
      return 0;
    }
    const kind = arg("kind") === "max" ? "max" : "actual";
    const entry: Entry = { workflow, run, usd, kind, at: new Date().toISOString() };
    save(
      dir,
      `days/${today}/${workflow}-${run}.json`,
      `${JSON.stringify(entry)}\n`,
      `${workflow} ${run}: $${usd}`,
    );
    const v = decide(readDay(dayDir), 0);
    console.log(`Recorded $${usd.toFixed(4)} for ${workflow}. ${v.message}`);
    return 0;
  }

  console.error(
    "usage: ai-spend.ts check --workflow <name> --need <usd> | record --workflow <name> --usd <usd>",
  );
  return 2;
}

// Run only when started directly, so the tests can import the pieces above.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  process.exitCode = await main();
