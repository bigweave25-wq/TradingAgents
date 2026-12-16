import { zonedInstant } from "../core/calendar.ts";
import { newYorkNow } from "../core/clock.ts";
import type { DeskConfig } from "../core/types.ts";

/**
 * The feature freeze: after the gap-review fixes, only fixes merge until the desk has run its morning
 * scan on time on enough trading days. It holds back new features, not data: paper trading, grading and
 * the lab go on. While it holds, the nightly swarm doesn't draft new rules, and the weekly overseer
 * (which reads the README) proposes fixes only, as it always has.
 */
export const FREEZE_DEFAULT_DAYS = 20;

export interface RunLike {
  kind: string;
  startedAt: string;
  finishedAt: string | null;
}

export interface FreezeStatus {
  on: boolean;
  since: string;
  onTimeDays: number;
  needed: number;
}

/**
 * New York sessions since the freeze began on which a morning scan started before the 9:30 open and
 * finished. A day with no such scan (a missed or late run) simply doesn't count.
 */
export function onTimeDays(runs: readonly RunLike[], since: string): number {
  const days = new Set<string>();
  for (const r of runs) {
    if (r.kind !== "scan" || !r.finishedAt) continue;
    const at = new Date(r.startedAt);
    const ny = newYorkNow(at);
    if (ny.date < since) continue;
    if (at.getTime() < zonedInstant(ny.date, "09:30", "America/New_York").getTime()) days.add(ny.date);
  }
  return days.size;
}

export function freezeStatus(
  config: Pick<DeskConfig, "freeze">,
  runs: readonly RunLike[],
): FreezeStatus | null {
  const f = config.freeze;
  if (!f) return null;
  const needed = f.onTimeDays ?? FREEZE_DEFAULT_DAYS;
  const done = onTimeDays(runs, f.since);
  return { on: done < needed, since: f.since, onTimeDays: done, needed };
}

export function freezeLine(s: FreezeStatus): string {
  return s.on
    ? `🧊 Feature freeze: ${s.onTimeDays} of ${s.needed} on-time trading days. Fixes only until then.`
    : `🧊 Feature freeze over: ${s.onTimeDays} on-time trading days since ${s.since}. New features can merge again.`;
}
