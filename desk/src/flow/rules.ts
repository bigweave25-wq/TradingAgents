// Your plain-English rules: /rule queues one from your phone, the nightly check has the rule writer
// read it and the lab test it with its usual checks, and the answer comes back by Telegram. A rule that
// passes joins the lab's next full retest (once a quarter) with every other strategy and goes through
// the council like them: it never alerts just because you wrote it. Paper only. Kept in the ledger, never in the public app.

import type { Ledger } from "../core/db.ts";
import type { Recipe } from "../core/types.ts";
import { customRecipe, type RuleDraft } from "../engine/customRule.ts";

const QUEUE = "rules:queue";
const SAVED = "rules:saved";
export const RULES = { maxQueued: 3, maxSaved: 30, maxSwarmSaved: 20, maxTried: 200 } as const;
const TRIED = "swarm:tried";

/** A swarm draft already tested, for the swarm to learn from. */
export interface TriedRule {
  summary: string;
  verdict: "passed" | "failed";
  why: string;
}

export interface SavedRule {
  num: number;
  text: string;
  draft: RuleDraft;
  recipeId: string;
  testedAt: string;
  verdict: "passed" | "failed";
  /** One line per market tested. */
  lines: string[];
  /** Who wrote it: you (/rule) or the nightly strategy swarm. Absent means you. */
  source?: "you" | "swarm";
}

function read<T>(ledger: Ledger, key: string, fallback: T): T {
  try {
    const raw = ledger.getState(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}

export const queuedRules = (ledger: Ledger): string[] => read<string[]>(ledger, QUEUE, []);
export const savedRules = (ledger: Ledger): SavedRule[] => read<SavedRule[]>(ledger, SAVED, []);

/** Queues a rule's text. False when the queue is full or the text is empty. */
export function queueRule(ledger: Ledger, text: string): boolean {
  const t = text.trim().slice(0, 1000);
  const q = queuedRules(ledger);
  if (!t || q.length >= RULES.maxQueued) return false;
  ledger.setState(QUEUE, JSON.stringify([...q, t]));
  return true;
}

export function takeQueuedRule(ledger: Ledger): string | null {
  const [first, ...rest] = queuedRules(ledger);
  ledger.setState(QUEUE, JSON.stringify(rest));
  return first ?? null;
}

export function nextRuleNum(ledger: Ledger): number {
  return Math.max(0, ...savedRules(ledger).map((r) => r.num)) + 1;
}

/** Saves a tested rule. Yours and the swarm's are capped separately, so its finds never push out yours. */
export function saveRule(ledger: Ledger, rule: SavedRule): void {
  const all = [...savedRules(ledger).filter((r) => r.num !== rule.num), rule];
  const mine = all.filter((r) => r.source !== "swarm").slice(-RULES.maxSaved);
  const swarm = all.filter((r) => r.source === "swarm").slice(-RULES.maxSwarmSaved);
  const keep = new Set([...mine, ...swarm]);
  ledger.setState(SAVED, JSON.stringify(all.filter((r) => keep.has(r))));
}

/** Every swarm draft tested and its verdict, newest last: what the swarm learns from. */
export const swarmTried = (ledger: Ledger): TriedRule[] => read<TriedRule[]>(ledger, TRIED, []);

export function noteSwarmTried(ledger: Ledger, tried: readonly TriedRule[]): void {
  ledger.setState(TRIED, JSON.stringify([...swarmTried(ledger), ...tried].slice(-RULES.maxTried)));
}

/** The rules that passed, as recipes for the lab's full retest. */
export function passedRuleRecipes(ledger: Ledger): Recipe[] {
  return savedRules(ledger)
    .filter((r) => r.verdict === "passed")
    .map((r) => customRecipe(r.draft, r.num, r.source === "swarm" ? "swarm-rule" : "my-rule"));
}

/** /rules on your phone: what you've sent and how each did. */
export function rulesText(ledger: Ledger): string {
  const saved = savedRules(ledger);
  const queued = queuedRules(ledger);
  const lines = saved
    .slice(-10)
    .map(
      (r) =>
        `#${r.num}${r.source === "swarm" ? " (swarm)" : ""} ${r.verdict === "passed" ? "PASSED" : "failed"}: ${r.draft.summary}`,
    );
  if (queued.length) lines.push(`${queued.length} waiting to be tested tonight.`);
  return lines.length
    ? `Your rules (paper only):\n${lines.join("\n")}`
    : "No rules yet. Send one like: /rule buy when the close is above the 20-day high and volume is twice its 20-day average";
}

/**
 * Every rule the lab tests is one more try, and the luck filter (deflated Sharpe) already counts each
 * one through the trial ledger. Fewer tries keep that filter honest, so tests are capped per 30 days:
 * your /rule texts and the swarm's drafts each have their own allowance.
 */
export const TEST_CAPS = { you: 8, swarm: 40, days: 30 } as const;
const TESTS = "rules:tests";

type TestSource = "you" | "swarm";

function testLog(ledger: Ledger): { at: string; source: TestSource }[] {
  try {
    const v = JSON.parse(ledger.getState(TESTS) ?? "[]") as { at: string; source: TestSource }[];
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}

export function testsLeft(ledger: Ledger, source: TestSource, now = new Date()): number {
  const since = now.getTime() - TEST_CAPS.days * 86_400_000;
  const used = testLog(ledger).filter((t) => t.source === source && Date.parse(t.at) >= since).length;
  return Math.max(0, TEST_CAPS[source] - used);
}

export function noteTest(ledger: Ledger, source: TestSource, now = new Date()): void {
  const since = now.getTime() - TEST_CAPS.days * 86_400_000;
  const kept = testLog(ledger).filter((t) => Date.parse(t.at) >= since);
  ledger.setState(TESTS, JSON.stringify([...kept, { at: now.toISOString(), source }]));
}
