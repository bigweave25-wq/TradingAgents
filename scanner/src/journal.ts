import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { JournalEntry } from "./types.ts";

/** The paper trading journal: one JSON line per alert, with its outcome once the session has traded. */
export function readJournal(path: string): JournalEntry[] {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  return text
    .split("\n")
    .filter((line) => line.trim())
    .map((line, i) => {
      try {
        return JSON.parse(line) as JournalEntry;
      } catch {
        throw new Error(`${path}:${i + 1} is not valid JSON`);
      }
    });
}

/** Rewrites the journal in full, through a temporary file so a crash cannot leave it half written. */
export function writeJournal(path: string, entries: readonly JournalEntry[]): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, entries.map((e) => JSON.stringify(e)).join("\n") + (entries.length ? "\n" : ""));
  renameSync(tmp, path);
}

/** The key that makes a repeated scan on the same morning log nothing new. */
export const alertKey = (e: { symbol: string; side: string; basedOn: string }) =>
  `${e.symbol}|${e.side}|${e.basedOn}`;
