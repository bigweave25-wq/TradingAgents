import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { newYorkNow } from "../src/core/clock.ts";
import { Ledger } from "../src/core/db.ts";
import { morningListSent } from "../src/flow/digest.ts";
import {
  claimSlot,
  cronMatches,
  gateDecision,
  heldLateNote,
  holdLateNote,
  LATE_LIMIT_MINUTES,
  lastSlot,
  lateRefusal,
  readTrigger,
  releaseSlot,
  sameDaySlot,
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

test("a re-run of a timed run (attempt 2 or later) runs again, even though its slot already ran", () => {
  const ledger = new Ledger(":memory:");
  const env = { DESK_EVENT: "workflow_dispatch", DESK_SLOT: "2026-12-16T13:08:00Z" };
  const first = readTrigger({ ...env, GITHUB_RUN_ATTEMPT: "1" }, at("2026-12-16T13:09:00Z"));
  assert.equal(claimSlot(ledger, "scan", first, at("2026-12-16T13:09:00Z")), null);
  const rerun = readTrigger({ ...env, GITHUB_RUN_ATTEMPT: "2" }, at("2026-12-16T13:30:00Z"));
  assert.equal(rerun.attempt, 2);
  assert.equal(claimSlot(ledger, "scan", rerun, at("2026-12-16T13:30:00Z")), null, "the re-run goes ahead");
  assert.match(triggerLine(rerun), /Re-run \(attempt 2\)/);
  // A new run for the same slot (attempt 1) still does nothing.
  assert.match(claimSlot(ledger, "scan", first, at("2026-12-16T13:31:00Z")) ?? "", /already ran/);
  ledger.close();
});

test("a slot in the future is refused, so a typo can't take tomorrow's slot", () => {
  const now = at("2026-12-16T09:18:00Z");
  assert.throws(
    () => readTrigger({ DESK_EVENT: "workflow_dispatch", DESK_SLOT: "2026-12-16T13:08:00Z" }, now),
    /is in the future/,
  );
  // A clock a little ahead of GitHub's is fine.
  const t = readTrigger({ DESK_EVENT: "workflow_dispatch", DESK_SLOT: "2026-12-16T09:20:00Z" }, now);
  assert.equal(t.lateMinutes, 0);
});

test("a late scan finds whether today's other scan slot already ran", () => {
  const ledger = new Ledger(":memory:");
  const onTime = { how: "dispatch" as const, cron: null, slot: at("2026-12-16T13:08:00Z"), lateMinutes: 0 };
  const late = {
    how: "schedule" as const,
    cron: "8 12 * * 1-5",
    slot: at("2026-12-16T12:08:00Z"),
    lateMinutes: 100,
  };
  assert.equal(claimSlot(ledger, "scan", late, at("2026-12-16T13:48:00Z")), null);
  assert.equal(sameDaySlot(ledger, "scan", late), null, "its own slot does not count");
  assert.equal(claimSlot(ledger, "scan", onTime, at("2026-12-16T13:08:30Z")), null);
  assert.deepEqual(sameDaySlot(ledger, "scan", late), at("2026-12-16T13:08:00Z"));
  // Another day's scan, or today's intraday, does not count.
  const tomorrow = { ...late, slot: at("2026-12-17T12:08:00Z") };
  assert.equal(sameDaySlot(ledger, "scan", tomorrow), null);
  assert.equal(sameDaySlot(ledger, "intraday", late), null);
  ledger.close();
});

test("a late scan when today's scan already ran: no phone note, not marked late", () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-slot-"));
  const slot = new Date(Date.now() - 5 * 3_600_000);
  slot.setUTCSeconds(0, 0);
  const db = join(dir, "desk.db");
  const run = (env: NodeJS.ProcessEnv) =>
    spawnSync(
      process.execPath,
      ["--disable-warning=ExperimentalWarning", "desk/src/cli.ts", "scan", "--db", db],
      {
        cwd: fileURLToPath(new URL("../../", import.meta.url)),
        env: { PATH: process.env.PATH, ...env },
        encoding: "utf8",
      },
    );
  try {
    // The on-time scan of the same UTC day, recorded as the desk records it.
    const ledger = new Ledger(db);
    const other = new Date(slot);
    other.setUTCMinutes(other.getUTCMinutes() === 0 ? 1 : 0);
    ledger.setState(slotKey("scan", other), new Date().toISOString());
    ledger.close();
    const late = run({ DESK_EVENT: "workflow_dispatch", DESK_SLOT: slot.toISOString() });
    assert.equal(late.status, 0, late.stderr);
    assert.doesNotMatch(late.stdout, /^Late run: /m, "late=yes is not set");
    assert.match(late.stdout, /already ran today/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a morning list already sent today (even by hand) makes a late scan copy silent", () => {
  const ledger = new Ledger(":memory:");
  const late = {
    how: "schedule" as const,
    cron: "8 12 * * 1-5",
    slot: at("2026-12-16T12:08:00Z"),
    lateMinutes: 531,
  };
  const now = at("2026-12-16T21:00:00Z");
  assert.equal(morningListSent(ledger, late, now), false, "no list yet: the warning stands");
  ledger.setState("digest:2026-12-16", "2026-12-16T13:11:00.000Z");
  assert.equal(morningListSent(ledger, late, now), true);
  // A scan for an earlier day is not covered by today's list.
  const yesterday = { ...late, slot: at("2026-12-15T12:08:00Z") };
  assert.equal(morningListSent(ledger, yesterday, now), false);
  ledger.close();
});

test("a late scan copy after a morning list sent by hand: no phone note", (t) => {
  // The slot has to fall on today's New York date, or it is (rightly) not covered by today's list. Keep it
  // up to 5 hours back but never before New York midnight; just after midnight no late slot fits today.
  const lateMinutes = Math.min(5 * 60, newYorkNow().minutes - 2);
  if (lateMinutes < 120) {
    t.skip("too close to New York midnight for a late slot on the same day");
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), "desk-slot-"));
  const slot = new Date(Date.now() - lateMinutes * 60_000);
  slot.setUTCSeconds(0, 0);
  const db = join(dir, "desk.db");
  try {
    const ledger = new Ledger(db);
    for (const t of [new Date(), slot])
      ledger.setState(`digest:${newYorkNow(t).date}`, new Date().toISOString());
    ledger.close();
    const late = spawnSync(
      process.execPath,
      ["--disable-warning=ExperimentalWarning", "desk/src/cli.ts", "scan", "--db", db],
      {
        cwd: fileURLToPath(new URL("../../", import.meta.url)),
        env: { PATH: process.env.PATH, DESK_EVENT: "workflow_dispatch", DESK_SLOT: slot.toISOString() },
        encoding: "utf8",
      },
    );
    assert.equal(late.status, 0, late.stderr);
    assert.doesNotMatch(late.stdout, /^Late run: /m);
    assert.match(late.stdout, /morning list already went to the phone/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a late-scan note found in quiet hours waits for the morning list, then is cleared", () => {
  const ledger = new Ledger(":memory:");
  assert.equal(heldLateNote(ledger), null);
  holdLateNote(ledger, "⏰ The morning scan started 16 h 43 min late (the 2026-12-15 scan).");
  assert.match(heldLateNote(ledger) ?? "", /16 h 43 min late/);
  holdLateNote(ledger, null);
  assert.equal(heldLateNote(ledger), null);
  const cli = readFileSync(new URL("../src/cli.ts", import.meta.url), "utf8");
  assert.match(
    cli,
    /if \(isQuietTime\(wallClock\(new Date\(\), config\.timezone\)\)\) \{[\s\S]{0,300}holdLateNote\(/,
  );
  assert.match(cli, /const lateNote = heldLateNote\(ledger\);\s*if \(lateNote\) extra\.push\(lateNote\);/);
  ledger.close();
});

test("the gate keeps GitHub's late or duplicate 15-minute scans out of the queue", () => {
  const sched = (cron: string, extra: Record<string, string> = {}) => ({
    DESK_EVENT: "schedule",
    DESK_SCHEDULE: cron,
    COMMAND: "intraday",
    ...extra,
  });
  // On time, no clock: it runs.
  assert.equal(gateDecision(sched("30,45 12 * * 1-5"), at("2026-12-16T12:50:00Z")).go, true);
  // 36 minutes late: too late to send ideas, so it never takes a place in the queue.
  const stale = gateDecision(sched("30,45 12 * * 1-5"), at("2026-12-16T13:21:00Z"));
  assert.equal(stale.go, false);
  assert.match(stale.why, /36 minutes late/);
  // With the desk's clock on, GitHub's copy of a 15-minute scan never queues: the clock runs it.
  const clock = gateDecision(sched("30,45 12 * * 1-5", { DESK_CLOCK: "on" }), at("2026-12-16T12:46:00Z"));
  assert.equal(clock.go, false);
  assert.match(clock.why, /clock/);
  // Every other command, and every run that isn't GitHub's schedule, goes ahead.
  assert.equal(
    gateDecision(
      { ...sched("8 13 * * 1-5", { DESK_CLOCK: "on" }), COMMAND: "scan" },
      at("2026-12-17T05:00:00Z"),
    ).go,
    true,
    "a late scan still runs: it says so on the phone if no scan ran that day",
  );
  assert.equal(gateDecision({ DESK_EVENT: "workflow_dispatch", COMMAND: "intraday" }, new Date()).go, true);
  assert.equal(gateDecision({ DESK_EVENT: "push" }, new Date()).go, true);
});

test("the gate script runs from a checkout of just itself and trigger.ts, and fails open", () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-gate-"));
  const src = fileURLToPath(new URL("../src/", import.meta.url));
  try {
    mkdirSync(join(dir, "desk/src/flow"), { recursive: true });
    copyFileSync(join(src, "gate.ts"), join(dir, "desk/src/gate.ts"));
    copyFileSync(join(src, "flow/trigger.ts"), join(dir, "desk/src/flow/trigger.ts"));
    const out = join(dir, "out");
    const gate = (env: NodeJS.ProcessEnv) => {
      writeFileSync(out, "");
      const r = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", "desk/src/gate.ts"], {
        cwd: dir,
        env: { PATH: process.env.PATH, GITHUB_OUTPUT: out, ...env },
        encoding: "utf8",
      });
      assert.equal(r.status, 0, r.stderr);
      return { stdout: r.stdout, output: readFileSync(out, "utf8") };
    };
    const off = gate({
      DESK_EVENT: "schedule",
      DESK_SCHEDULE: "30,45 12 * * 1-5",
      COMMAND: "intraday",
      DESK_CLOCK: "on",
    });
    assert.equal(off.output, "go=false\n");
    assert.match(off.stdout, /clock/);
    assert.equal(
      gate({ DESK_EVENT: "schedule", DESK_SCHEDULE: "8 13 * * 1-5", COMMAND: "scan" }).output,
      "go=true\n",
    );
    // A cron it can't read: it lets the run through rather than lose it.
    const odd = gate({ DESK_EVENT: "schedule", DESK_SCHEDULE: "nonsense", COMMAND: "intraday" });
    assert.equal(odd.output, "go=true\n");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the weekly league, the lab and the tap check also run once per slot", () => {
  const ledger = new Ledger(":memory:");
  const slot = at("2026-12-19T09:23:00Z");
  const clock = { how: "dispatch" as const, cron: null, slot, lateMinutes: 0 };
  const github = { how: "schedule" as const, cron: "23 9 * * 6", slot, lateMinutes: 40 };
  for (const command of ["weekly", "lab", "telegram"]) {
    assert.equal(claimSlot(ledger, command, clock, at("2026-12-19T09:23:30Z")), null, command);
    assert.match(
      claimSlot(ledger, command, github, at("2026-12-19T10:03:00Z")) ?? "",
      /already ran/,
      command,
    );
  }
  ledger.close();
});
