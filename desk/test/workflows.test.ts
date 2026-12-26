import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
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
  assert.ok(runs.some((r) => r.includes("pip install -q -r desk/quant/requirements.txt")));
  assert.ok(
    runs.some((r) => r.includes("pytest -q quant/tests")),
    "the quant desk's tests",
  );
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

test("broker order tools are denied under any connector name, and look-up tools are not", () => {
  const settings = JSON.parse(readFileSync(new URL(".claude/settings.json", root), "utf8")) as {
    permissions: { deny: string[] };
  };
  // In a deny rule, * stands for any text, and the pattern must match the tool's whole name.
  const patterns = settings.permissions.deny.filter((rule) => /^[\w*]+$/.test(rule));
  const denied = (tool: string) =>
    patterns.some((rule) => new RegExp(`^${rule.replaceAll("*", ".*")}$`).test(tool));
  // The same connector has a different prefix depending on how a session loads it.
  for (const prefix of ["", "claude_ai_"]) {
    for (const tool of ["create_order_instruction", "delete_order_instruction"])
      assert.ok(denied(`mcp__${prefix}Interactive_Brokers_IBKR__${tool}`), `${prefix}IBKR ${tool}`);
    for (const tool of ["place_stock_instruction", "place_option_strategy_instruction", "revoke_instruction"])
      assert.ok(denied(`mcp__${prefix}Webull__${tool}`), `${prefix}Webull ${tool}`);
    for (const tool of ["Interactive_Brokers_IBKR__get_account_positions", "Webull__get_open_orders"])
      assert.ok(!denied(`mcp__${prefix}${tool}`), `${prefix}${tool} only reads`);
  }
});

test("Claude sessions in this repo are denied edits to desk.yml, which only Ryan changes", () => {
  const settings = JSON.parse(readFileSync(new URL(".claude/settings.json", root), "utf8")) as {
    permissions: { deny: string[] };
  };
  // An Edit rule covers every built-in tool that writes files.
  assert.ok(settings.permissions.deny.includes("Edit(**/.github/workflows/desk.yml)"));
  assert.ok(existsSync(new URL(".github/workflows/desk.yml", root)), "the rule names a file that exists");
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
const stepNamed = <S extends Step>(steps: S[], name: string): S => {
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

interface QuantYml {
  on: { schedule: { cron: string }[]; workflow_dispatch: { inputs: { command: { options: string[] } } } };
  permissions: Record<string, string>;
  concurrency: { group: string; "cancel-in-progress": boolean };
  jobs: Record<
    "quant" | "tidy",
    Job & {
      permissions: Record<string, string>;
      "timeout-minutes": string | number;
      steps: (Job["steps"][number] & { "working-directory"?: string })[];
    }
  >;
}
const quantYml = () => workflow("quant.yml") as unknown as QuantYml;

test("quant.yml: each schedule picks its command once, weekly improve on Saturday, score on weekday evenings", () => {
  const q = quantYml();
  const crons = q.on.schedule.map((s) => s.cron);
  assert.equal(new Set(crons).size, crons.length);
  const command = stepNamed(q.jobs.quant.steps, "pick").env?.COMMAND ?? "";
  const named = [...command.matchAll(/github\.event\.schedule == '([^']+)'/g)].map((m) => m[1] ?? "");
  for (const cron of crons) assert.equal(named.filter((n) => n === cron).length, 1, cron);
  for (const n of named) assert.ok(crons.includes(n), `COMMAND names "${n}", which is not a schedule`);
  const expr = command
    .trim()
    .replace(/^\$\{\{/, "")
    .replace(/\}\}$/, "");
  const pick = new Function("github", "inputs", `return ${expr};`) as (g: unknown, i: unknown) => string;
  const want: Record<string, string> = { "41 6 * * 6": "improve", "19 1 * * 2-6": "score" };
  assert.deepEqual(Object.keys(want).sort(), [...crons].sort());
  for (const cron of crons)
    assert.equal(pick({ event_name: "schedule", event: { schedule: cron } }, {}), want[cron], cron);
  for (const c of ["improve", "score"]) {
    assert.ok(q.on.workflow_dispatch.inputs.command.options.includes(c));
    assert.equal(pick({ event_name: "workflow_dispatch", event: {} }, { command: c }), c);
  }
  for (const cron of crons) {
    const [minute, hour, , , dow] = cron.split(" ");
    assert.ok(!["0", "30"].includes(minute ?? ""), `${cron}: a jittered minute, not :00 or :30`);
    if (want[cron] === "score") {
      // Tue-Sat 01:xx UTC is Mon-Fri 8 or 9 PM in New York: after the close and the after-hours
      // session, and long before the desk's morning scan (12:08 / 13:08 UTC, desk.yml).
      assert.equal(dow, "2-6");
      assert.ok(Number(hour) >= 1 && Number(hour) < 8, cron);
    } else {
      // Saturday, done before the desk's weekly league report (09:23 UTC) reads report.md.
      assert.equal(dow, "6");
      assert.ok(Number(hour) < 8, cron);
    }
  }
  const desk = workflow("desk.yml") as unknown as DeskYml;
  assert.ok(
    desk.on.schedule.some((s) => s.cron === "8 12 * * 1-5") &&
      desk.on.schedule.some((s) => s.cron === "23 9 * * 6"),
  );
  assert.match(String(q.jobs.quant["timeout-minutes"]), /'41 6 \* \* 6' \|\| inputs\.command == 'improve'/);
});

test("every workflow file is valid YAML, and no GitHub expression is cut short by an unquoted #", () => {
  // An unquoted " #" starts a comment, so YAML still parses but the value is cut off. In overseer.yml that
  // left SOURCE ending mid-expression, and GitHub refused to start the weekly overseer.
  const files = readdirSync(new URL(".github/workflows/", root)).filter((f) => /\.ya?ml$/.test(f));
  assert.ok(files.includes("overseer.yml"), "the workflow folder is found");
  const cutShort: string[] = [];
  const walk = (value: unknown, where: string) => {
    if (typeof value === "string") {
      if (value.split("${{").length !== value.split("}}").length) cutShort.push(`${where}: ${value}`);
    } else if (Array.isArray(value)) for (const [i, v] of value.entries()) walk(v, `${where}[${i}]`);
    else if (value && typeof value === "object")
      for (const [k, v] of Object.entries(value)) walk(v, `${where}.${k}`);
  };
  for (const f of files) walk(workflow(f), f);
  assert.deepEqual(cutShort, [], "a GitHub expression is cut short, often by an unquoted #");
});

test("every workflow pins each action to a full commit SHA", () => {
  for (const name of [
    "desk.yml",
    "taps.yml",
    "bars-fetch.yml",
    "tests.yml",
    "quant.yml",
    "intraday-research.yml",
    "market-research.yml",
  ]) {
    const jobs = (workflow(name) as { jobs: Record<string, Job> }).jobs;
    for (const [id, job] of Object.entries(jobs))
      for (const s of job.steps ?? [])
        if (s.uses) assert.match(s.uses, /^[\w.-]+\/[\w./-]+@[0-9a-f]{40}$/, `${name} ${id}: ${s.uses}`);
  }
});

test("quant.yml: minimal permissions, one run at a time, the desk's Alpaca secret names, no phone", () => {
  const q = quantYml();
  assert.deepEqual(q.permissions, { contents: "read" });
  assert.deepEqual(q.concurrency, { group: "quant", "cancel-in-progress": false });
  assert.deepEqual(q.jobs.quant.permissions, { contents: "read", actions: "read" });
  assert.deepEqual(q.jobs.tidy.permissions, { actions: "write" });
  for (const job of Object.values(q.jobs))
    assert.ok(Number(job["timeout-minutes"]) > 0 || /\d/.test(String(job["timeout-minutes"])));
  const text = readFileSync(new URL(".github/workflows/quant.yml", root), "utf8");
  const update = stepNamed(q.jobs.quant.steps, "update");
  assert.equal(update.env?.ALPACA_API_KEY_ID, gh("secrets.ALPACA_API_KEY_ID"));
  assert.equal(update.env?.ALPACA_API_SECRET_KEY, gh("secrets.ALPACA_API_SECRET_KEY"));
  const deskText = readFileSync(new URL(".github/workflows/desk.yml", root), "utf8");
  assert.match(
    deskText,
    /ALPACA_API_KEY_ID: \$\{\{ secrets\.ALPACA_API_KEY_ID \}\}/,
    "the same names as the desk",
  );
  assert.doesNotMatch(text, /TELEGRAM_|ANTHROPIC_API_KEY/, "no phone and no AI");
  assert.match(
    update.run ?? "",
    /quant-bars\.py desk\/quant-bars \.github\/scripts\/quant-bars-request\.json/,
  );
  assert.match(update.run ?? "", /::error::/, "missing keys fail loudly");
  const run = stepNamed(q.jobs.quant.steps, "run") as Step & { "working-directory"?: string };
  assert.equal(run["working-directory"], "desk");
  assert.match(run.run ?? "", /python3 -m quant improve --bars quant-bars --state quant-state/);
  assert.match(
    run.run ?? "",
    /python3 -m quant score --bars quant-bars --state quant-state --out quant-state\/picks\.json/,
  );
  assert.match(run.run ?? "", /sed -E/, "only a masked tail of the private log is printed");
  assert.match(run.run ?? "", /exit "\$status"/, "a failed run fails red");
});

test("quant.yml keeps its state and the bars private: encrypted caches, an encrypted backup, never the bars", () => {
  const q = quantYml();
  const steps = q.jobs.quant.steps;
  const vault = (id: string) => stepNamed(steps, id).run ?? "";
  assert.equal(
    vault("Open the cached state"),
    ".github/scripts/ledger-vault.sh unpack desk/quant-state desk/quant-vault",
  );
  assert.equal(vault("lock"), ".github/scripts/ledger-vault.sh pack desk/quant-state desk/quant-vault");
  assert.equal(
    stepNamed(steps, "lock").env?.EXCLUDE,
    "desk/quant-state/cache",
    "the rebuildable cache stays out",
  );
  assert.match(
    stepNamed(steps, "lock").if ?? "",
    /^always\(\)/,
    "saved even after a failed run: every try stays counted",
  );
  assert.equal(
    vault("lockbars"),
    ".github/scripts/ledger-vault.sh pack desk/quant-bars desk/quant-bars-vault",
  );
  for (const s of steps.filter((x) => x.uses?.startsWith("actions/cache/")))
    assert.ok(
      ["desk/quant-vault", "desk/quant-bars-vault"].includes(s.with?.path ?? ""),
      `only vaults are cached: ${s.with?.path}`,
    );
  const uploads = steps.filter((s) => s.uses?.startsWith("actions/upload-artifact@"));
  assert.equal(uploads.length, 1);
  assert.equal(uploads[0]?.with?.name, "quant-state-backup");
  assert.match(
    vault("pack"),
    /--exclude=desk\/quant-state\/cache desk\/quant-state \|\s*openssl enc -aes-256-cbc/,
  );
  assert.doesNotMatch(vault("pack"), /quant-bars/, "the backup never holds the bars");
  assert.match(stepNamed(steps, "pack").if ?? "", /github\.ref == 'refs\/heads\/main'/);
  const text = readFileSync(new URL(".github/workflows/quant.yml", root), "utf8");
  assert.doesNotMatch(
    text,
    /git (add|commit|push)|contents: write|gh release/,
    "nothing is committed or published",
  );
  const ignore = readFileSync(new URL(".gitignore", root), "utf8");
  for (const dir of ["desk/quant-state/", "desk/quant-vault/", "desk/quant-bars/", "desk/quant-bars-vault/"])
    assert.ok(ignore.split("\n").includes(dir), `.gitignore lists ${dir}`);
});

test("desk.yml restores Quinn's picks for the morning scan and the weekly report, read-only and never fatal", () => {
  const { steps } = deskJob().jobs.desk;
  const restore = steps.find((s) => s.id === "quant") as Job["steps"][number];
  assert.ok(restore?.uses?.startsWith("actions/cache/restore@"));
  assert.equal(restore.with?.path, "desk/quant-vault");
  assert.equal(restore.with?.["restore-keys"], "quant-vault-");
  assert.equal(restore["continue-on-error"], true);
  for (const c of ["scan", "weekly"]) {
    assert.match(restore.if ?? "", new RegExp(`needs\\.gate\\.outputs\\.command == '${c}'`));
    assert.match(restore.if ?? "", new RegExp(`inputs\\.command == '${c}'`));
  }
  assert.match(restore.if ?? "", /github\.event_name != 'push'/);
  const open = stepNamed(steps, "Open the quant picks") as Job["steps"][number];
  assert.equal(open["continue-on-error"], true);
  assert.equal(open.run, ".github/scripts/ledger-vault.sh unpack desk/quant-state desk/quant-vault");
  assert.ok(
    !steps.some((s) => s.uses?.startsWith("actions/cache/save@") && s.with?.path === "desk/quant-vault"),
    "the desk never saves the quant state",
  );
  // It must come before the run, and the desk's picksPath is where it unpacks.
  const at = (id: string) => steps.findIndex((s) => s.id === id || s.name === id);
  assert.ok(at("quant") < at("run"));
  const config = JSON.parse(readFileSync(new URL("desk/config/desk.json", root), "utf8"));
  assert.equal(config.quant.picksPath, "quant-state/picks.json");
});

test("the keepalive re-enables every workflow that has a schedule, so none goes quiet after 60 days", () => {
  const desk = workflow("desk.yml") as { jobs: Record<string, Job> };
  const script = (desk.jobs.keepalive?.steps ?? []).map((s) => (s as { run?: string }).run ?? "").join("\n");
  const scheduled = readdirSync(new URL(".github/workflows/", root))
    .filter((f) => f.endsWith(".yml"))
    .filter((f) => {
      const on = (workflow(f) as { on?: { schedule?: unknown[] } }).on;
      return Array.isArray(on?.schedule) && on.schedule.length > 0;
    });
  assert.ok(scheduled.includes("quant.yml") && scheduled.includes("desk.yml"));
  for (const f of scheduled)
    assert.match(
      script,
      new RegExp(`actions/workflows/${f.replace(".", "\\.")}/enable"`),
      `${f} is not kept alive`,
    );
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
    const r = spawnSync("bash", ["-c", script], {
      env: { EVENT: event, MINUTES: "350", KILL_FLAG: "k", KILL_SEEN: "s" },
      encoding: "utf8",
    });
    return r.stdout.trim();
  };
  assert.match(shift("05:41"), /outside the trading day/);
  assert.match(shift("23:10"), /outside the trading day/);
  assert.equal(shift("12:03"), "quick --minutes 350 --kill-flag k --kill-seen s");
  assert.equal(shift("20:00"), "quick --minutes 150 --kill-flag k --kill-seen s", "stops by 22:30 UTC");
  assert.equal(
    shift("05:41", "workflow_dispatch"),
    "quick --minutes 350 --kill-flag k --kill-seen s",
    "a shift by hand runs",
  );
});

test("Kill taps are handed to the IBKR bridge as bridge-kill artifacts, and taps are still answered after", () => {
  const taps = workflow("taps.yml") as {
    permissions: Record<string, string>;
    jobs: { answer: Job };
  };
  // Uploading an artifact needs no write permission: the job stays read-only.
  assert.deepEqual(taps.permissions, { contents: "read" });
  const steps = taps.jobs.answer.steps;
  const temp = gh("runner.temp");
  // The names the bridge looks for (desk/broker/ibkr_bridge/phone_kill.py, ARTIFACTS).
  const bridge = readFileSync(new URL("desk/broker/ibkr_bridge/phone_kill.py", root), "utf8");
  assert.match(bridge, /^ARTIFACTS = \("bridge-kill", "bridge-kill-2", "bridge-kill-3"\)$/m);
  const chain: [string, string, string][] = [
    ["answer", "Hand the Kill tap to the IBKR bridge", "bridge-kill"],
    ["answer2", "Hand the second Kill tap to the IBKR bridge", "bridge-kill-2"],
    ["answer3", "Hand the third Kill tap to the IBKR bridge", "bridge-kill-3"],
  ];
  for (const [id, handName, artifact] of chain) {
    const answer = stepNamed(steps, id);
    assert.equal(answer.env?.KILL_FLAG, `${temp}/${artifact}/kill.json`, id);
    // One file of Kills already handed on: a Kill stays in Telegram's queue until the desk's next run.
    assert.equal(answer.env?.KILL_SEEN, `${temp}/kill-seen`, id);
    assert.match(answer.run ?? "", /--kill-flag "\$KILL_FLAG" --kill-seen "\$KILL_SEEN"/, id);
    assert.match(answer.run ?? "", /if \[ -f "\$KILL_FLAG" \]; then echo "killed=yes"/, id);
    const hand = stepNamed(steps, handName);
    assert.equal(hand.if, `steps.${id}.outputs.killed == 'yes'`);
    assert.match(hand.uses ?? "", /^actions\/upload-artifact@[0-9a-f]{40}$/);
    assert.equal(hand.with?.name, artifact);
    assert.equal(hand.with?.path, `${temp}/${artifact}`);
    assert.ok(steps.indexOf(hand) === steps.indexOf(answer) + 1, `${artifact} is uploaded right after`);
  }
  for (const id of ["answer2", "answer3", "answer4"])
    assert.match(
      stepNamed(steps, id).if ?? "",
      /^!cancelled\(\) && steps\.answer\d?\.outputs\.killed == 'yes'$/,
    );
  const last = stepNamed(steps, "answer4");
  assert.match(last.run ?? "", /telegram quick --minutes "\$left"$/m);
  assert.doesNotMatch(last.run ?? "", /kill-flag/, "after three, taps are only answered");
});

test("intraday-research.yml: by hand only, read-only, the data keys in one step, nothing kept, nothing traded", () => {
  const wf = workflow("intraday-research.yml") as {
    on: Record<string, unknown>;
    permissions: unknown;
    concurrency: unknown;
    jobs: Record<string, { permissions: unknown; "timeout-minutes": number; steps: Step[] }>;
  };
  assert.deepEqual(Object.keys(wf.on), ["workflow_dispatch"], "no schedule, push or pull request");
  assert.deepEqual(wf.permissions, { contents: "read" });
  assert.deepEqual(wf.concurrency, { group: "intraday-research", "cancel-in-progress": false });
  const job = wf.jobs.research as (typeof wf.jobs)[string];
  assert.deepEqual(job.permissions, { contents: "read" });
  assert.ok(Number(job["timeout-minutes"]) > 0);
  const text = readFileSync(new URL(".github/workflows/intraday-research.yml", root), "utf8");
  const withSecrets = job.steps.filter((s) => JSON.stringify(s).includes("secrets."));
  assert.equal(withSecrets.length, 1, "the keys are used by one step only");
  assert.equal(withSecrets[0]?.env?.ALPACA_API_KEY_ID, gh("secrets.ALPACA_API_KEY_ID"));
  assert.equal(withSecrets[0]?.env?.ALPACA_API_SECRET_KEY, gh("secrets.ALPACA_API_SECRET_KEY"));
  assert.doesNotMatch(text, /secrets\.(?!ALPACA_API_(KEY_ID|SECRET_KEY)\b)[A-Z_]+/, "no other secret");
  assert.doesNotMatch(
    text,
    /upload-artifact|actions\/cache|gh release|git (push|commit|add)|TELEGRAM_|ANTHROPIC_API_KEY/,
  );
  for (const s of job.steps)
    assert.doesNotMatch(s.run ?? "", /\$\{\{/, "no expression inside a shell script");
  const run = job.steps.find((s) => s.name === "Run the intraday research");
  assert.match(run?.run ?? "", /python3 -m intraday/);
  assert.match(run?.run ?? "", /::error::/, "missing keys fail loudly");
});

test("market-research.yml: by hand only, read-only, the data keys in one step, nothing kept, nothing traded", () => {
  const wf = workflow("market-research.yml") as {
    on: Record<string, unknown>;
    permissions: unknown;
    concurrency: unknown;
    jobs: Record<string, { permissions: unknown; "timeout-minutes": number; steps: Step[] }>;
  };
  assert.deepEqual(Object.keys(wf.on), ["workflow_dispatch"], "no schedule, push or pull request");
  assert.deepEqual(wf.permissions, { contents: "read" });
  assert.deepEqual(wf.concurrency, { group: "market-research", "cancel-in-progress": false });
  const job = wf.jobs.research as (typeof wf.jobs)[string];
  assert.deepEqual(job.permissions, { contents: "read" });
  assert.ok(Number(job["timeout-minutes"]) > 0);
  const text = readFileSync(new URL(".github/workflows/market-research.yml", root), "utf8");
  const withSecrets = job.steps.filter((s) => JSON.stringify(s).includes("secrets."));
  assert.equal(withSecrets.length, 1, "the keys are used by one step only");
  assert.equal(withSecrets[0]?.env?.ALPACA_API_KEY_ID, gh("secrets.ALPACA_API_KEY_ID"));
  assert.equal(withSecrets[0]?.env?.ALPACA_API_SECRET_KEY, gh("secrets.ALPACA_API_SECRET_KEY"));
  assert.equal(
    withSecrets[0]?.env?.SEC_CONTACT_EMAIL,
    gh("secrets.SEC_CONTACT_EMAIL || vars.SEC_CONTACT_EMAIL"),
  );
  // The gamma task's Unusual Whales key reaches the run only when that task is picked.
  assert.equal(
    withSecrets[0]?.env?.UNUSUAL_WHALES_API_KEY,
    gh("inputs.task == 'gamma' && secrets.UNUSUAL_WHALES_API_KEY || ''"),
  );
  // So does the desk's Alpha Vantage key, for the rotation task.
  assert.equal(
    withSecrets[0]?.env?.ALPHAVANTAGE_API_KEY,
    gh("inputs.task == 'rotation' && secrets.ALPHAVANTAGE_API_KEY || ''"),
  );
  assert.doesNotMatch(
    text,
    /secrets\.(?!ALPACA_API_(KEY_ID|SECRET_KEY)\b|SEC_CONTACT_EMAIL\b|(UNUSUAL_WHALES|ALPHAVANTAGE)_API_KEY\b)[A-Z_]+/,
    "no other secret",
  );
  assert.doesNotMatch(
    text,
    /upload-artifact|actions\/cache|gh release|git (push|commit|add)|TELEGRAM_|ANTHROPIC_API_KEY/,
  );
  for (const s of job.steps)
    assert.doesNotMatch(s.run ?? "", /\$\{\{/, "no expression inside a shell script");
  const run = job.steps.find((s) => s.name === "Run the market research");
  assert.match(run?.run ?? "", /python3 -m research/);
  assert.match(run?.run ?? "", /::error::/, "missing keys fail loudly");
});
