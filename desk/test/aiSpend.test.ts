import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parse } from "yaml";
import {
  alertText,
  DAILY_CAP_USD,
  DESK_RESERVE_USD,
  decide,
  type Entry,
  readDay,
} from "../../scripts/ai-spend.ts";

const entry = (usd: number, workflow = "grok-review"): Entry => ({
  workflow,
  run: "1-1",
  usd,
  kind: "actual",
  at: "2026-12-18T00:00:00Z",
});

// TradingAgents' half of the $100-a-day combined cap: $50 here + $50 in betting-desk = $100 a day.
test("the cap is $50 a day, with the desk's own $20 always counted", () => {
  assert.equal(DAILY_CAP_USD, 50);
  assert.equal(DESK_RESERVE_USD, 20);
  const fresh = decide([], 0.25);
  assert.equal(fresh.allowed, true);
  assert.equal(fresh.total, 20.25);
});

test("a run that would pass $50 is paused; one that lands exactly on it is not", () => {
  assert.equal(decide([entry(26.75)], 3).allowed, true, "26.75 + 20 + 3 = 49.75");
  assert.equal(decide([entry(27)], 3).allowed, true, "exactly 50");
  const over = decide([entry(20), entry(7.5, "overseer")], 3);
  assert.equal(over.allowed, false, "27.50 + 20 + 3 = 50.50");
  assert.match(over.message, /paused until midnight UTC/);
  assert.match(alertText(over, "overseer"), /^AI CAP: overseer was paused/);
});

test("readDay adds up the day's files and skips broken or negative ones", () => {
  const dir = mkdtempSync(join(tmpdir(), "ai-spend-"));
  writeFileSync(join(dir, "a.json"), JSON.stringify(entry(0.04)));
  writeFileSync(join(dir, "b.json"), JSON.stringify(entry(3, "overseer")));
  writeFileSync(join(dir, "broken.json"), "{not json");
  writeFileSync(join(dir, "neg.json"), JSON.stringify(entry(-5)));
  writeFileSync(join(dir, "alerted"), "marker, not a cost");
  assert.equal(readDay(dir).length, 2);
  assert.equal(decide(readDay(dir), 0).spent, 3.04);
  assert.deepEqual(readDay(join(dir, "missing")), []);
});

interface Step {
  id?: string;
  name?: string;
  if?: string;
  run?: string;
}
const wf = (name: string) =>
  parse(readFileSync(new URL(`../../.github/workflows/${name}`, import.meta.url), "utf8")) as {
    jobs: Record<
      string,
      { needs?: string; if?: string; permissions?: Record<string, string>; steps: Step[] }
    >;
  };

test("grok-review.yml checks the cap before asking Grok, and records the cost after", () => {
  const steps = wf("grok-review.yml").jobs.review?.steps ?? [];
  const at = (id: string) => steps.findIndex((s) => s.id === id);
  assert.ok(at("cap") >= 0 && at("cap") < at("grok"), "the cap check comes first");
  assert.match(steps[at("grok")]?.if ?? "", /steps\.cap\.outputs\.allowed == 'yes'/);
  assert.match(steps[at("cap")]?.run ?? "", /ai-spend\.ts check --workflow grok-review --need 0\.25/);
  const record = steps.find((s) => s.name === "Record the cost");
  assert.match(record?.run ?? "", /ai-spend\.ts record --workflow grok-review/);
  assert.match(
    record?.if ?? "",
    /always\(\) && \(steps\.grok\.outcome == 'success' \|\| steps\.grok\.outcome == 'failure'\)/,
  );
});

test("overseer.yml checks the cap in its own job, keeps Claude's job read-only, and logs $3 a run", () => {
  const jobs = wf("overseer.yml").jobs;
  assert.match(
    jobs.budget?.steps.map((s) => s.run ?? "").join("\n") ?? "",
    /check --workflow overseer --need 3/,
  );
  assert.equal(jobs.review?.needs, "budget");
  assert.match(jobs.review?.if ?? "", /needs\.budget\.outputs\.allowed == 'yes'/);
  assert.deepEqual(
    jobs.review?.permissions,
    { contents: "read", issues: "read" },
    "Claude's job never holds a write token",
  );
  assert.match(
    jobs.spend?.steps.map((s) => s.run ?? "").join("\n") ?? "",
    /record --workflow overseer --usd 3 --kind max/,
  );
  assert.match(jobs.spend?.if ?? "", /always\(\)/);
});
