import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Ledger } from "../src/core/db.ts";
import {
  claimSlot,
  cronMatches,
  LATE_LIMIT_MINUTES,
  lastSlot,
  lateRefusal,
  readTrigger,
  releaseSlot,
  slotKey,
  triggerLine,
} from "../src/flow/trigger.ts";

const at = (iso: string) => new Date(iso);

test("cron strings match their UTC minutes: lists, ranges, steps and weekdays", () => {
  assert.ok(cronMatches("8 13 * * 1-5", at("2026-12-16T13:08:00Z")));
  assert.ok(!cronMatches("8 13 * * 1-5", at("2026-12-19T13:08:00Z")), "a Saturday");
  assert.ok(cronMatches("3,18,33,48 14-20 * * 1-5", at("2026-12-16T20:48:00Z")));
  assert.ok(!cronMatches("3,18,33,48 14-20 * * 1-5", at("2026-12-16T21:03:00Z")));
  assert.ok(cronMatches("*/15 * * * *", at("2026-12-16T21:45:00Z")));
  assert.ok(cronMatches("47 14 * * 0,6", at("2026-12-20T14:47:00Z")), "a Sunday");
  assert.ok(cronMatches("0 0 * * 7", at("2026-12-20T00:00:00Z")), "7 is Sunday too");
});

test("the last slot of a cron at or before now", () => {
  assert.deepEqual(lastSlot("8 13 * * 1-5", at("2026-12-16T13:25:30Z")), at("2026-12-16T13:08:00Z"));
  // The 16-hour-late run of Dec 16 (05:51 UTC): its slot was the day before.
  assert.deepEqual(lastSlot("8 12 * * 1-5", at("2026-12-16T05:51:00Z")), at("2026-12-15T12:08:00Z"));
  assert.equal(lastSlot("not a cron", at("2026-12-16T05:51:00Z")), null);
});

test("a scheduled run knows its cron and how late it started", () => {
  const t = readTrigger(
    { DESK_EVENT: "schedule", DESK_SCHEDULE: "8 13 * * 1-5" },
    at("2026-12-16T13:25:00Z"),
  );
  assert.equal(t.how, "schedule");
  assert.deepEqual(t.slot, at("2026-12-16T13:08:00Z"));
  assert.equal(t.lateMinutes, 17);
  assert.match(triggerLine(t), /schedule "8 13 \* \* 1-5".*13:08 UTC.*17 minutes late/);
});

test("a dispatched run carries its intended slot; one started by hand has none", () => {
  const t = readTrigger(
    { DESK_EVENT: "workflow_dispatch", DESK_SLOT: "2026-12-16T13:08:00Z" },
    at("2026-12-16T13:09:30Z"),
  );
  assert.equal(t.how, "dispatch");
  assert.equal(t.lateMinutes, 1);
  const hand = readTrigger({ DESK_EVENT: "workflow_dispatch", DESK_SLOT: "" }, at("2026-12-16T13:09:30Z"));
  assert.equal(hand.how, "manual");
  assert.equal(hand.slot, null);
  assert.match(triggerLine(hand), /by hand/);
  assert.throws(() => readTrigger({ DESK_EVENT: "workflow_dispatch", DESK_SLOT: "tomorrow" }, new Date()));
});

test("a scan more than 90 minutes late, or an intraday run more than 30, refuses to send ideas", () => {
  const late = (event: string, minutes: number) => ({
    how: event as "schedule",
    cron: "8 13 * * 1-5",
    slot: at("2026-12-16T13:08:00Z"),
    lateMinutes: minutes,
  });
  assert.equal(LATE_LIMIT_MINUTES.scan, 90);
  assert.equal(LATE_LIMIT_MINUTES.intraday, 30);
  assert.equal(lateRefusal("scan", late("schedule", 90)), null);
  assert.match(lateRefusal("scan", late("schedule", 1003)) ?? "", /16 h 43 min late.*no ideas/);
  assert.equal(lateRefusal("intraday", late("schedule", 30)), null);
  assert.match(lateRefusal("intraday", late("dispatch", 31)) ?? "", /31 min late/);
  // Other commands and runs started by hand are never refused for lateness.
  assert.equal(lateRefusal("review", late("schedule", 600)), null);
  assert.equal(lateRefusal("scan", { how: "manual", cron: null, slot: null, lateMinutes: null }), null);
});

test("a second trigger for the same command and slot does nothing", () => {
  const ledger = new Ledger(":memory:");
  const slot = at("2026-12-16T13:08:00Z");
  const cloud = { how: "dispatch" as const, cron: null, slot, lateMinutes: 0 };
  const github = { how: "schedule" as const, cron: "8 13 * * 1-5", slot, lateMinutes: 3 };
  assert.equal(claimSlot(ledger, "scan", cloud, at("2026-12-16T13:08:20Z")), null, "the first one runs");
  assert.ok(ledger.getState(slotKey("scan", slot)));
  assert.match(claimSlot(ledger, "scan", github, at("2026-12-16T13:11:00Z")) ?? "", /already ran/);
  // Another command, or another slot, is its own.
  assert.equal(claimSlot(ledger, "intraday", github, at("2026-12-16T13:11:00Z")), null);
  assert.equal(claimSlot(ledger, "scan", { ...github, slot: at("2026-12-17T13:08:00Z") }, new Date()), null);
  // A run by hand is never blocked and claims nothing.
  const hand = { how: "manual" as const, cron: null, slot: null, lateMinutes: null };
  assert.equal(claimSlot(ledger, "scan", hand, new Date()), null);
  assert.equal(claimSlot(ledger, "scan", hand, new Date()), null);
  ledger.close();
});

test("the desk command: a late scan sends nothing, and the same slot a second time does nothing", () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-slot-"));
  const slot = new Date(Date.now() - 5 * 3_600_000);
  slot.setUTCSeconds(0, 0);
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    DESK_EVENT: "workflow_dispatch",
    DESK_SLOT: slot.toISOString(),
  };
  const run = () =>
    spawnSync(
      process.execPath,
      ["--disable-warning=ExperimentalWarning", "desk/src/cli.ts", "scan", "--db", join(dir, "desk.db")],
      { cwd: fileURLToPath(new URL("../../", import.meta.url)), env, encoding: "utf8" },
    );
  try {
    const first = run();
    assert.equal(first.status, 0, first.stderr);
    assert.match(first.stdout, /Started by the desk's clock for the .* slot, 30\d minutes late/);
    assert.match(
      first.stdout,
      /The morning scan started 5 h \d+ min late \(limit 90 min\), so it sends no ideas/,
    );
    const second = run();
    assert.equal(second.status, 0, second.stderr);
    assert.match(second.stdout, /already ran/);
    // A bad slot is a setup mistake: exit 2.
    env.DESK_SLOT = "tomorrow";
    assert.equal(run().status, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a run that crashed gives its slot back, so the backup trigger can try again", () => {
  const ledger = new Ledger(":memory:");
  const slot = at("2026-12-16T21:17:00Z");
  const t = { how: "dispatch" as const, cron: null, slot, lateMinutes: 0 };
  assert.equal(claimSlot(ledger, "review", t, at("2026-12-16T21:17:10Z")), null);
  releaseSlot(ledger, "review", t);
  assert.equal(ledger.getState(slotKey("review", slot)), null);
  assert.equal(claimSlot(ledger, "review", t, at("2026-12-16T22:17:10Z")), null, "the backup runs it");
  ledger.close();
});
