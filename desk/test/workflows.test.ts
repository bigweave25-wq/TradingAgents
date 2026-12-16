import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { parse } from "yaml";

/**
 * The workflow files the desk depends on. A cron string is written twice in desk.yml: once to start the
 * run and once to pick its command. A mismatch silently ran "telegram check" and still showed green.
 */
const root = new URL("../../", import.meta.url);
const workflow = (name: string) =>
  parse(readFileSync(new URL(`.github/workflows/${name}`, root), "utf8")) as Record<string, unknown>;

interface DeskYml {
  on: { schedule: { cron: string }[] };
  jobs: Record<"desk" | "gate", { steps: { id?: string; env?: Record<string, string> }[] }>;
}

/** The schedule-to-command mapping: the gate job's "pick" step. */
const scheduleMapping = (desk: DeskYml) =>
  desk.jobs.gate.steps.find((s) => s.id === "pick")?.env?.COMMAND ?? "";

test("every schedule in desk.yml picks its command exactly once, and every command's schedule exists", () => {
  const desk = workflow("desk.yml") as unknown as DeskYml;
  const crons = desk.on.schedule.map((s) => s.cron);
  assert.equal(new Set(crons).size, crons.length, "no schedule is listed twice");
  const command = scheduleMapping(desk);
  const named = [...command.matchAll(/github\.event\.schedule == '([^']+)'/g)].map((m) => m[1] ?? "");
  assert.ok(named.length > 0, "the COMMAND mapping names schedules");
  for (const cron of crons)
    assert.equal(
      named.filter((n) => n === cron).length,
      1,
      `schedule "${cron}" must appear once in COMMAND, or it falls through to telegram check`,
    );
  for (const n of named) assert.ok(crons.includes(n), `COMMAND names "${n}", which is not a schedule`);
  // GitHub's && and || work like JavaScript's on strings, so the mapping can be run here as written.
  const expr = command
    .trim()
    .replace(/^\$\{\{/, "")
    .replace(/\}\}$/, "");
  const pick = new Function("github", `return ${expr};`) as (g: unknown) => string;
  const want: Record<string, string> = {
    "8 12 * * 1-5": "scan",
    "8 13 * * 1-5": "scan",
    "17 21-22 * * 1-5": "review",
    "38 0 * * *": "crypto",
    "53 21 * * 1-5": "futures",
    "23 9 * * 6": "weekly",
    "23 3 * * 6": "lab",
    "47 2 * * *": "telegram check",
    "47 14 * * 0,6": "telegram check",
  };
  for (const cron of crons) assert.equal(pick({ event: { schedule: cron } }), want[cron] ?? "intraday", cron);
});

test("the summer opening check has its own run, mapped to the intraday scan", () => {
  const desk = workflow("desk.yml") as unknown as DeskYml;
  // 9:18 New York in summer, as 14:18 is in winter: 11 minutes before the 9:29 end of the window, for
  // GitHub's late starts and the run's setup.
  assert.ok(desk.on.schedule.some((s) => s.cron === "18 13 * * 1-5"));
  assert.ok(!desk.on.schedule.some((s) => s.cron === "26 13 * * 1-5"), "7:26 MT left 3 minutes");
  const command = scheduleMapping(desk);
  assert.match(
    command,
    /\(github\.event\.schedule == '3,33 8-11 \* \* 1-5'[^)]*'18 13 \* \* 1-5'[^)]*\) && 'intraday'/,
  );
});

test("desk.yml reads the SEC contact email from a secret or a variable, and its comments match", () => {
  const text = readFileSync(new URL(".github/workflows/desk.yml", root), "utf8");
  assert.match(
    text,
    /SEC_CONTACT_EMAIL: \$\{\{ secrets\.SEC_CONTACT_EMAIL \|\| vars\.SEC_CONTACT_EMAIL \}\}/,
  );
  assert.doesNotMatch(text, /none is cancelled/, "GitHub cancels a waiting run when a newer one queues");
  assert.doesNotMatch(text, /capped at \$100/, "the AI cap is $500 a month");
  assert.ok(!existsSync(new URL(".github/workflows/schedule-test.yml", root)), "the schedule test is done");
});

test("CI runs the desk tests and the bridge tests on every pull request and push to main", () => {
  const ci = workflow("tests.yml") as {
    on: { push: { branches: string[] }; pull_request: unknown };
    jobs: Record<string, { steps: { run?: string }[] }>;
  };
  assert.deepEqual(ci.on.push.branches, ["main"]);
  assert.ok("pull_request" in ci.on);
  const runs = Object.values(ci.jobs).flatMap((j) => j.steps.map((s) => s.run ?? ""));
  assert.ok(runs.some((r) => r.includes("npm ci")));
  assert.ok(
    runs.some((r) => r.includes("desk/test/guard.test.ts")),
    "the paper-only guard test",
  );
  assert.ok(runs.some((r) => r.includes("npm run -s test:desk")));
  assert.ok(runs.some((r) => r.includes("pip install -r desk/broker/requirements.txt pytest")));
  assert.ok(runs.some((r) => r.includes("pytest -q desk/broker/tests")));
});

test("Claude sessions in this repo are denied every broker order, cancel and write tool", () => {
  const settings = JSON.parse(readFileSync(new URL(".claude/settings.json", root), "utf8")) as {
    permissions: { deny: string[] };
  };
  const deny = new Set(settings.permissions.deny);
  for (const tool of ["place_stock_order", "cancel_all_orders", "close_all_positions"])
    assert.ok(deny.has(`mcp__alpaca__${tool}`), `alpaca ${tool}`);
  for (const tool of [
    "place_stock_instruction",
    "place_option_single_instruction",
    "place_option_strategy_instruction",
    "place_crypto_instruction",
    "place_futures_instruction",
    "place_algo_instruction",
    "revoke_instruction",
    "create_watchlist",
    "delete_watchlist",
    "update_watchlist",
    "update_watchlist_instruments",
    "add_watchlist_instruments",
    "remove_watchlist_instruments",
  ])
    assert.ok(deny.has(`mcp__Webull__${tool}`), `Webull ${tool}`);
});

interface Step {
  id?: string;
  name?: string;
  if?: string;
  env?: Record<string, string>;
  run?: string;
}
interface Job {
  if?: string;
  needs?: string | string[];
  concurrency?: { group: string; "cancel-in-progress": string | boolean };
  outputs?: Record<string, string>;
  steps: (Step & { uses?: string; with?: Record<string, string>; "continue-on-error"?: boolean })[];
}
const deskJob = () =>
  workflow("desk.yml") as unknown as {
    on: { workflow_dispatch: { inputs: Record<string, { required?: boolean; type?: string }> } };
    concurrency?: unknown;
    jobs: { desk: Job; gate: Job } & Record<string, Job>;
  };
/** A GitHub expression as written in the YAML, from what goes between the double braces. */
const gh = (inner: string) => `$\{{ ${inner} }}`;
const stepNamed = (steps: Step[], name: string) => {
  const step = steps.find((s) => s.name === name || s.id === name);
  assert.ok(step, `desk.yml has the step "${name}"`);
  return step;
};

test("push runs have their own queue: they can't cancel or replace a scheduled or dispatched run", () => {
  const desk = deskJob();
  // On the desk job, not the workflow, so the gate job decides before anything queues.
  assert.equal(desk.concurrency, undefined);
  const queue = desk.jobs.desk.concurrency;
  assert.equal(queue?.group, gh("github.event_name == 'push' && 'desk-push' || 'desk'"));
  assert.equal(queue?.["cancel-in-progress"], gh("github.event_name == 'push'"));
  const text = readFileSync(new URL(".github/workflows/desk.yml", root), "utf8");
  assert.doesNotMatch(
    text,
    /no run starts at :00 or :15 in hours 12 and 13, just after the morning scan \(see/,
  );
});

test("push runs are read-only: no phone, no ledger save, no backup", () => {
  const { steps } = deskJob().jobs.desk;
  const run = stepNamed(steps, "run");
  for (const secret of ["TELEGRAM_BOT_TOKEN", "TELEGRAM_CHAT_ID"])
    assert.equal(
      run.env?.[secret],
      gh(`github.event_name != 'push' && secrets.${secret} || ''`),
      `a push run never gets ${secret}`,
    );
  assert.match(
    stepNamed(steps, "pack").if ?? "",
    /github\.event_name == 'workflow_dispatch' && \(inputs\.slot == '' \|\| inputs\.command == 'scan'\)/,
    "a backup after the morning scan and after a run by hand, not after every clock run",
  );
  for (const name of ["lock", "pack"])
    assert.match(stepNamed(steps, name).if ?? "", /github\.event_name != 'push'/, `${name} skips push runs`);
});

test("the run step tells the desk what started it, and a dispatched run can name its slot", () => {
  const desk = deskJob();
  const slot = desk.on.workflow_dispatch.inputs.slot;
  assert.ok(slot, "a slot input");
  assert.notEqual(slot.required, true, "optional: a run by hand has no slot");
  const env = stepNamed(desk.jobs.desk.steps, "run").env ?? {};
  assert.equal(env.DESK_EVENT, gh("github.event_name"));
  assert.equal(env.DESK_SCHEDULE, gh("github.event.schedule"));
  assert.equal(env.DESK_SLOT, gh("inputs.slot"));
});

test("health pings: the shared one stays, and scan and review each have their own, at /fail when they fail", () => {
  const { steps } = deskJob().jobs.desk;
  const shared = stepNamed(steps, "Ping the run-health monitor");
  assert.equal(shared.env?.PING_URL, gh("secrets.HEALTHCHECKS_PING_URL"));
  for (const [command, secret] of [
    ["scan", "HEALTHCHECK_URL_SCAN"],
    ["review", "HEALTHCHECK_URL_REVIEW"],
  ] as const) {
    const step = steps.find((s) => Object.values(s.env ?? {}).some((v) => v.includes(`secrets.${secret}`)));
    assert.ok(step, `a step pings ${secret}`);
    assert.match(
      step.if ?? "",
      new RegExp(`steps\\.run\\.outputs\\.command == '${command}'`),
      `only ${command} runs`,
    );
    assert.match(step.run ?? "", /\/fail/);
    assert.match(step.run ?? "", /LATE/, "a run too late to send ideas counts as failed");
  }
  assert.match(stepNamed(steps, "run").run ?? "", /echo "command=\$COMMAND" >> "\$GITHUB_OUTPUT"/);
});

test("a gate job keeps GitHub's late or duplicate 15-minute scans out of the desk's queue", () => {
  const { jobs } = deskJob();
  const gate = jobs.gate;
  assert.equal(gate.concurrency, undefined, "the gate itself never queues");
  assert.equal(gate.if, "github.event_name == 'schedule'", "runs by hand or by the clock skip it");
  const checkout = gate.steps.find((s) => s.uses?.startsWith("actions/checkout@"));
  assert.deepEqual((checkout?.with?.["sparse-checkout"] ?? "").trim().split("\n").sort(), [
    "desk/src/flow/trigger.ts",
    "desk/src/gate.ts",
  ]);
  assert.equal(checkout?.with?.["persist-credentials"], false);
  const check = stepNamed(gate.steps, "check");
  assert.equal(check.env?.DESK_CLOCK, gh("vars.DESK_CLOCK"));
  assert.equal(check.env?.COMMAND, gh("steps.pick.outputs.command"));
  assert.match(check.run ?? "", /node .*desk\/src\/gate\.ts/);
  // It fails open: a gate that breaks lets the run through.
  for (const s of gate.steps.filter((x) => x.id !== "pick"))
    assert.equal(s["continue-on-error"], true, s.name ?? s.uses ?? "");
  assert.equal(gate.outputs?.go, gh("steps.check.outputs.go != 'false'"));
  // The desk job waits for it, runs when it is skipped, and stays out when it says no.
  assert.equal(jobs.desk.needs, "gate");
  assert.equal(
    jobs.desk.if,
    "!cancelled() && (github.event_name != 'schedule' || needs.gate.outputs.go == 'true')",
  );
  const command = stepNamed(jobs.desk.steps, "run").env?.COMMAND ?? "";
  assert.match(command, /needs\.gate\.outputs\.command/);
  assert.doesNotMatch(command, /github\.event\.schedule ==/, "one mapping, in the gate");
});

test("the clock can start every timed command, and the lab gets its long timeout either way", () => {
  const desk = workflow("desk.yml") as {
    on: { workflow_dispatch: { inputs: { command: { options: string[] } } } };
    jobs: { desk: { "timeout-minutes": string } };
  };
  const options = desk.on.workflow_dispatch.inputs.command.options;
  for (const c of ["scan", "intraday", "review", "futures", "crypto", "telegram check", "weekly", "lab"])
    assert.ok(options.includes(c), c);
  assert.match(desk.jobs.desk["timeout-minutes"], /inputs\.command == 'lab' \|\|/);
});

test("every command in the Run workflow menu passes the run step's list, resume included", () => {
  const desk = workflow("desk.yml") as {
    on: { workflow_dispatch: { inputs: { command: { options: string[] } } } };
    jobs: { desk: { steps: { id?: string; run?: string }[] } };
  };
  const options = desk.on.workflow_dispatch.inputs.command.options;
  assert.ok(options.includes("resume"), "the hosted desk can clear the kill switch");
  assert.ok(!options.some((o) => o.includes("--halt")), "the drawdown halt is never cleared from the menu");
  const run = desk.jobs.desk.steps.find((s) => s.id === "run")?.run ?? "";
  const allowed = [
    ...(/case "\$COMMAND" in\s*\n\s*(.*?)\)\s*;;/.exec(run)?.[1] ?? "").matchAll(/"([^"]+)"/g),
  ].map((m) => m[1]);
  for (const o of options)
    assert.ok(allowed.includes(o), `"${o}" is in the menu but the run step refuses it`);
});

test("dashboard deployments never overlap: a merge's and a timed run's take turns", () => {
  const { jobs } = deskJob();
  assert.deepEqual(jobs.pages?.concurrency, { group: "desk-pages", "cancel-in-progress": false });
});

test("tap-answer shifts never cancel each other, and a late night shift stops at once", () => {
  const taps = workflow("taps.yml") as {
    concurrency: { group: string; "cancel-in-progress": boolean };
    jobs: { answer: { steps: { name?: string; run?: string }[] } };
  };
  assert.equal(taps.concurrency["cancel-in-progress"], false);
  const run = taps.jobs.answer.steps.find((s) => s.name === "Answer taps")?.run ?? "";
  // The window check, run in bash with a fake clock and a fake npm.
  const shift = (hhmm: string, event = "schedule") => {
    const [h, m] = hhmm.split(":");
    const script = run
      .replace("$(date -u +%H)", h ?? "")
      .replace("$(date -u +%M)", m ?? "")
      .replace("npm run desk -- telegram quick", "echo quick");
    const r = spawnSync("bash", ["-c", script], { env: { EVENT: event, MINUTES: "350" }, encoding: "utf8" });
    return r.stdout.trim();
  };
  assert.match(shift("05:41"), /outside the trading day/);
  assert.match(shift("23:10"), /outside the trading day/);
  assert.equal(shift("12:03"), "quick --minutes 350");
  assert.equal(shift("20:00"), "quick --minutes 150", "stops by 22:30 UTC");
  assert.equal(shift("05:41", "workflow_dispatch"), "quick --minutes 350", "a shift by hand runs");
});
