// What started this run, and when it was meant to start. GitHub's own schedule can fire hours late (on
// Dec 16 the morning scans came 16 to 18 hours late), and the cloud server's clock (desk/broker/cloud)
// dispatches the same jobs on time with the slot they are for. desk.yml passes both in:
//   DESK_EVENT     the GitHub event: schedule, workflow_dispatch or push
//   DESK_SCHEDULE  the cron string that fired, for a scheduled run
//   DESK_SLOT      the intended start (an ISO time), for a dispatched run
// and GitHub sets GITHUB_RUN_ATTEMPT: above 1 for "Re-run jobs".
// A run too late to be useful sends no ideas, and a second trigger for a slot that already ran does
// nothing, so GitHub's schedule can stay on as a backup to the server's.
import type { Ledger } from "../core/db.ts";

export interface Trigger {
  /** schedule: GitHub's cron. dispatch: sent with a slot (the cloud clock). manual: by hand, no slot. */
  how: "schedule" | "dispatch" | "manual" | "push";
  cron: string | null;
  /** When the run was meant to start, or null for one started by hand. */
  slot: Date | null;
  /** Whole minutes between the slot and this run's start, or null without a slot. */
  lateMinutes: number | null;
  /** GitHub's run attempt: 2 or more for a re-run, which runs even if its slot already ran. */
  attempt?: number;
}

/** The most a run may be late and still send ideas. Other commands only log how late they are. */
export const LATE_LIMIT_MINUTES = { scan: 90, intraday: 30 } as const;

/**
 * The commands a slot belongs to: a second trigger for the same slot does nothing. "telegram" is the
 * overnight and weekend tap check ("telegram check"); by hand, with no slot, every command runs.
 */
export const SLOTTED = new Set([
  "scan",
  "intraday",
  "review",
  "futures",
  "crypto",
  "weekly",
  "lab",
  "telegram",
]);

/** How far in the future a slot may be: a server clock a little ahead of GitHub's. */
const FUTURE_SLOT_MINUTES = 5;

/** One cron field as the set of values it allows, or null when it can't be read. */
function field(text: string, min: number, max: number): Set<number> | null {
  const out = new Set<number>();
  for (const part of text.split(",")) {
    const m = /^(\*|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/.exec(part);
    if (!m) return null;
    const lo = m[1] === "*" ? min : Number(m[2]);
    const hi = m[1] === "*" ? max : m[3] !== undefined ? Number(m[3]) : m[4] ? max : lo;
    const step = m[4] ? Number(m[4]) : 1;
    if (lo < min || hi > max || lo > hi || step < 1) return null;
    for (let v = lo; v <= hi; v += step) out.add(v);
  }
  return out;
}

/** The five fields of a cron string (minute hour day month weekday), or null. Weekday 7 is Sunday. */
function parseCron(cron: string): Set<number>[] | null {
  const parts = cron.trim().split(/\s+/);
  if (parts.length !== 5) return null;
  const limits: [number, number][] = [
    [0, 59],
    [0, 23],
    [1, 31],
    [1, 12],
    [0, 7],
  ];
  const fields = parts.map((p, i) => field(p, ...(limits[i] as [number, number])));
  if (fields.some((f) => f === null)) return null;
  const sets = fields as Set<number>[];
  if (sets[4]?.has(7)) sets[4].add(0);
  return sets;
}

function matches(f: Set<number>[], at: Date): boolean {
  const [min, hour, dom, month, dow] = f as [Set<number>, Set<number>, Set<number>, Set<number>, Set<number>];
  return (
    min.has(at.getUTCMinutes()) &&
    hour.has(at.getUTCHours()) &&
    dom.has(at.getUTCDate()) &&
    month.has(at.getUTCMonth() + 1) &&
    dow.has(at.getUTCDay())
  );
}

/** True when the cron (GitHub's: UTC) fires at this minute. */
export function cronMatches(cron: string, at: Date): boolean {
  const f = parseCron(cron);
  return f !== null && matches(f, at);
}

/** The cron's last firing at or before `now`, looking back up to `days` days, or null. */
export function lastSlot(cron: string, now: Date, days = 8): Date | null {
  const f = parseCron(cron);
  if (!f) return null;
  const t = new Date(now);
  t.setUTCSeconds(0, 0);
  for (let i = 0; i <= days * 1440; i++) {
    if (matches(f, t)) return new Date(t);
    t.setUTCMinutes(t.getUTCMinutes() - 1);
  }
  return null;
}

/** What started this run, from the environment desk.yml sets. Throws on a slot that isn't a time. */
export function readTrigger(env: NodeJS.ProcessEnv, now: Date): Trigger {
  const event = (env.DESK_EVENT ?? "").trim();
  const attempt = Math.max(1, Math.floor(Number(env.GITHUB_RUN_ATTEMPT ?? 1)) || 1);
  const late = (slot: Date) => Math.max(0, Math.floor((now.getTime() - slot.getTime()) / 60_000));
  if (event === "schedule") {
    const cron = (env.DESK_SCHEDULE ?? "").trim();
    const slot = cron ? lastSlot(cron, now) : null;
    return { how: "schedule", cron: cron || null, slot, lateMinutes: slot ? late(slot) : null, attempt };
  }
  if (event === "push") return { how: "push", cron: null, slot: null, lateMinutes: null, attempt };
  const raw = (env.DESK_SLOT ?? "").trim();
  if (!raw) return { how: "manual", cron: null, slot: null, lateMinutes: null, attempt };
  const slot = new Date(raw);
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d/.test(raw) || Number.isNaN(slot.getTime()))
    throw new Error(`the slot "${raw}" is not a time like 2026-12-16T13:08:00Z`);
  slot.setUTCSeconds(0, 0);
  // A slot typed by hand for later today would take that slot, and the real run would then do nothing.
  if (slot.getTime() - now.getTime() > FUTURE_SLOT_MINUTES * 60_000)
    throw new Error(
      `the slot "${raw}" is in the future. Leave the slot empty to run now; only the desk's clock fills it in`,
    );
  return { how: "dispatch", cron: null, slot, lateMinutes: late(slot), attempt };
}

const hhmm = (d: Date) => d.toISOString().slice(11, 16);

/** How long, in plain words: "17 min", "16 h 43 min". */
export function howLong(minutes: number): string {
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return h ? `${h} h ${m} min` : `${m} min`;
}

/** One line for the log: which trigger started the run and how late, and whether it is a re-run. */
export function triggerLine(t: Trigger): string {
  const line = startLine(t);
  return (t.attempt ?? 1) > 1 && t.slot
    ? `${line} Re-run (attempt ${t.attempt}): it runs even if its slot already ran.`
    : line;
}

function startLine(t: Trigger): string {
  const late =
    t.lateMinutes === null ? "" : `, ${t.lateMinutes} minute${t.lateMinutes === 1 ? "" : "s"} late`;
  if (t.how === "schedule")
    return t.slot
      ? `Started by GitHub's schedule "${t.cron}" for its ${hhmm(t.slot)} UTC slot${late}.`
      : `Started by GitHub's schedule "${t.cron ?? "unknown"}" (its slot could not be found).`;
  if (t.how === "dispatch" && t.slot)
    return `Started by the desk's clock for the ${t.slot.toISOString().slice(0, 16)} UTC slot${late}.`;
  if (t.how === "push") return "Started by a merge (read-only).";
  return "Started by hand.";
}

/** Why this run must not send ideas because it started too late, or null. */
export function lateRefusal(command: string, t: Trigger): string | null {
  const limit = LATE_LIMIT_MINUTES[command as keyof typeof LATE_LIMIT_MINUTES];
  if (limit === undefined || t.lateMinutes === null || t.lateMinutes <= limit) return null;
  const what = command === "scan" ? "The morning scan" : "The 15-minute scan";
  return `${what} started ${howLong(t.lateMinutes)} late (limit ${limit} min), so it sends no ideas: their prices would be stale.`;
}

/** Whether a run of desk.yml goes ahead, decided by its gate job before anything queues. */
export interface Gate {
  go: boolean;
  why: string;
}

/**
 * The gate job in desk.yml (src/gate.ts). GitHub's queue for the desk holds one running run and one
 * waiting run, and a newer waiting run cancels the older one, before the desk can look at its slot. So
 * GitHub's copy of a 15-minute scan stays out of the queue when it would do nothing: when it is too
 * late to send ideas, or when the desk's clock is on (repository variable DESK_CLOCK=on) and starts
 * these scans itself. Everything else goes ahead and is sorted out by the desk (claimSlot, lateRefusal).
 * Reads DESK_EVENT, DESK_SCHEDULE, COMMAND and DESK_CLOCK.
 */
export function gateDecision(env: NodeJS.ProcessEnv, now: Date): Gate {
  if ((env.DESK_EVENT ?? "").trim() !== "schedule")
    return { go: true, why: "Not GitHub's schedule: the run goes ahead." };
  const command = (env.COMMAND ?? "").trim();
  if (command !== "intraday")
    return { go: true, why: `GitHub's schedule for ${command || "a run"}: it goes ahead.` };
  if ((env.DESK_CLOCK ?? "").trim().toLowerCase() === "on")
    return {
      go: false,
      why: "The desk's clock starts the 15-minute scans (DESK_CLOCK is on), so GitHub's copy stays out of the queue, where it could push out a waiting run.",
    };
  const t = readTrigger(env, now);
  if (t.lateMinutes !== null && t.lateMinutes > LATE_LIMIT_MINUTES.intraday)
    return {
      go: false,
      why: `${triggerLine(t)} Too late to send ideas, so it stays out of the queue.`,
    };
  return { go: true, why: triggerLine(t) };
}

/** The state key that records a command already ran for a slot. */
export const slotKey = (command: string, slot: Date) => `slot:${command}:${slot.toISOString().slice(0, 16)}Z`;

/** Slot records older than this are deleted as new ones are written. */
const KEEP_DAYS = 14;

/**
 * Records that this command ran for this slot, or says it already did. Returns null when the run should
 * go ahead, else why it must do nothing. A run with no slot (started by hand) always goes ahead.
 */
export function claimSlot(
  ledger: Ledger,
  command: string,
  t: Trigger,
  now: Date = new Date(),
): string | null {
  if (!t.slot || !SLOTTED.has(command)) return null;
  const key = slotKey(command, t.slot);
  const before = ledger.getState(key);
  // "Re-run jobs" on a run that went red: the user asked for it again, so it runs.
  if (before && (t.attempt ?? 1) <= 1)
    return `This ${command} slot (${t.slot.toISOString().slice(0, 16)} UTC) already ran, started ${before.slice(0, 16)} UTC. Nothing to do.`;
  ledger.setState(key, now.toISOString());
  ledger.pruneState("slot:", new Date(now.getTime() - KEEP_DAYS * 86_400_000).toISOString());
  return null;
}

/**
 * Another slot of the same command that already ran on the same UTC day as this run's slot, or null.
 * The two morning scan slots (12:08 and 13:08 UTC) are one desk day: when either ran, a late copy of
 * the other loses nothing.
 */
export function sameDaySlot(ledger: Ledger, command: string, t: Trigger): Date | null {
  if (!t.slot) return null;
  const own = slotKey(command, t.slot);
  const other = ledger
    .stateKeys(`slot:${command}:${t.slot.toISOString().slice(0, 10)}`)
    .find((k) => k !== own);
  return other ? new Date(`${other.slice(`slot:${command}:`.length, -1)}:00Z`) : null;
}

/** A run that crashed gives its slot back, so the backup trigger for the same slot can try again. */
export function releaseSlot(ledger: Ledger, command: string, t: Trigger): void {
  if (t.slot && SLOTTED.has(command)) ledger.deleteState(slotKey(command, t.slot));
}

const LATE_NOTE = "late:held";

/** Keeps a late-scan note (found in quiet hours) for the next morning list; null clears it. */
export function holdLateNote(ledger: Ledger, text: string | null): void {
  if (text) ledger.setState(LATE_NOTE, text);
  else ledger.deleteState(LATE_NOTE);
}

/** The late-scan note waiting for the morning list, or null. */
export const heldLateNote = (ledger: Ledger): string | null => ledger.getState(LATE_NOTE) || null;
