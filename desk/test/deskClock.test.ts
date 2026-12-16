import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";

/**
 * The desk's clock on the cloud server (desk/broker/cloud): systemd timers that start the timed runs on
 * the minute through GitHub's workflow_dispatch. Their minutes must be exactly desk.yml's, so GitHub's
 * backup run for a slot finds it already ran.
 */
const root = fileURLToPath(new URL("../../", import.meta.url));
const cloud = join(root, "desk/broker/cloud");
/** Each timer's name and the desk.yml command it starts. */
const CLOCKED: Record<string, string> = {
  scan: "scan",
  intraday: "intraday",
  review: "review",
  futures: "futures",
  crypto: "crypto",
  check: "telegram check",
  weekly: "weekly",
  lab: "lab",
};

const range = (field: string, lo: number, hi: number, sep: string): number[] => {
  if (field === "*") return Array.from({ length: hi - lo + 1 }, (_, i) => lo + i);
  return field.split(",").flatMap((part) => {
    const [a, b] = part.split(sep).map(Number) as [number, number | undefined];
    return b === undefined ? [a] : Array.from({ length: b - a + 1 }, (_, i) => a + i);
  });
};
/** Every weekday, hour and minute a 5-field UTC cron fires at, as "d hh:mm" (0 = Sunday). */
function cronTimes(cron: string): string[] {
  const [m = "", h = "", dom = "", mon = "", dow = ""] = cron.split(" ");
  assert.equal(`${dom} ${mon}`, "* *", `${cron}: only minute, hour and weekday are used`);
  const days = range(dow, 0, 6, "-").map((d) => d % 7);
  return days.flatMap((d) =>
    range(h, 0, 23, "-").flatMap((hh) => range(m, 0, 59, "-").map((mm) => `${d} ${hh}:${mm}`)),
  );
}
/** The same for a timer's OnCalendar line, in the forms the desk clock uses. */
function calendarTimes(spec: string): string[] {
  const match = /^(Mon\.\.Fri|\*-\*-\*|Sat|Sat,Sun) ([\d.,]+):([\d.,]+) UTC$/.exec(spec);
  assert.ok(match, `OnCalendar "${spec}" is "Mon..Fri", "Sat", "Sat,Sun" or "*-*-*", then "H:M UTC"`);
  const days = {
    "Mon..Fri": [1, 2, 3, 4, 5],
    Sat: [6],
    "Sat,Sun": [6, 0],
    "*-*-*": [0, 1, 2, 3, 4, 5, 6],
  }[match[1] ?? ""] as number[];
  return days.flatMap((d) =>
    range(match[2] ?? "", 0, 23, "..").flatMap((hh) =>
      range(match[3] ?? "", 0, 59, "..").map((mm) => `${d} ${hh}:${mm}`),
    ),
  );
}

/** desk.yml's schedules per command, read from the COMMAND mapping of the gate's pick step. */
function scheduleByCommand(): Map<string, string[]> {
  const desk = parse(readFileSync(join(root, ".github/workflows/desk.yml"), "utf8")) as {
    jobs: { gate: { steps: { id?: string; env?: Record<string, string> }[] } };
  };
  const mapping = desk.jobs.gate.steps.find((s) => s.id === "pick")?.env?.COMMAND ?? "";
  const out = new Map<string, string[]>();
  let pending: string[] = [];
  for (const m of mapping.matchAll(/(schedule == |&& )'([^']+)'/g)) {
    if (m[1] === "schedule == ") pending.push(m[2] ?? "");
    else if (pending.length) {
      out.set(m[2] ?? "", [...(out.get(m[2] ?? "") ?? []), ...pending]);
      pending = [];
    }
  }
  return out;
}

test("the clock's timers fire on exactly desk.yml's minutes, command by command", () => {
  const crons = scheduleByCommand();
  for (const [name, command] of Object.entries(CLOCKED)) {
    const timer = readFileSync(join(cloud, `desk-clock-${name}.timer`), "utf8");
    assert.match(timer, new RegExp(`^Unit=desk-clock@${name}\\.service$`, "m"));
    assert.match(timer, /^Persistent=false$/m, "a missed slot is not run late");
    assert.match(timer, /^AccuracySec=1s$/m);
    const fromTimer = [...timer.matchAll(/^OnCalendar=(.+)$/gm)].flatMap((m) => calendarTimes(m[1] ?? ""));
    const fromCron = (crons.get(command) ?? []).flatMap(cronTimes);
    assert.ok(fromCron.length > 0, `desk.yml has a schedule for ${command}`);
    assert.deepEqual([...new Set(fromTimer)].sort(), [...new Set(fromCron)].sort(), command);
  }
  const timers = readdirSync(cloud).filter((f) => f.startsWith("desk-clock-") && f.endsWith(".timer"));
  assert.deepEqual(
    timers.sort(),
    Object.keys(CLOCKED)
      .map((c) => `desk-clock-${c}.timer`)
      .sort(),
  );
  // Every command desk.yml's schedule runs has a timer: none depends on GitHub's schedule alone.
  assert.deepEqual([...crons.keys()].sort(), Object.values(CLOCKED).sort());
  const service = readFileSync(join(cloud, "desk-clock@.service"), "utf8");
  assert.match(service, /^ExecStart=\/home\/trader\/TradingAgents\/desk\/broker\/cloud\/desk-clock\.sh %i$/m);
});

const SECRET = "github_pat_NEVER_PRINT_ME";
const BOT = "123:BOT_NEVER_PRINT_ME";

/** Runs desk-clock.sh with a fake curl that answers GitHub with the given HTTP codes in turn. */
function runClock(command: string, codes: string[]) {
  const dir = mkdtempSync(join(tmpdir(), "desk-clock-"));
  const calls = join(dir, "calls.log");
  writeFileSync(join(dir, "codes"), codes.join("\n"));
  writeFileSync(
    join(dir, "curl"),
    `#!/usr/bin/env bash
config="$(cat)"
{ echo "ARGS: $*"; echo "CONFIG: $config"; } >> "${calls}"
if [[ "$config" == *api.telegram.org* ]]; then exit 0; fi
code="$(head -n 1 "${dir}/codes")"; sed -i 1d "${dir}/codes"
printf '%s' "$code"
[ "$code" = "000" ] && exit 7
exit 0
`,
  );
  chmodSync(join(dir, "curl"), 0o755);
  writeFileSync(
    join(dir, "env"),
    `GITHUB_TOKEN_DISPATCH=${SECRET}\nGITHUB_REPOSITORY=owner/repo\nBRIDGE_TELEGRAM_BOT_TOKEN=${BOT}\nTELEGRAM_CHAT_ID=42\n`,
  );
  const run = spawnSync("bash", [join(cloud, "desk-clock.sh"), command], {
    env: {
      PATH: `${dir}:${process.env.PATH}`,
      DESK_CLOCK_ENV_FILE: join(dir, "env"),
      DESK_CLOCK_WAIT: "0",
    },
    encoding: "utf8",
  });
  const log = readFileSync(calls, "utf8");
  rmSync(dir, { recursive: true, force: true });
  const args = log.split("\n").filter((l) => l.startsWith("ARGS: "));
  return { ...run, log, args, github: args.filter((a) => a.includes("/dispatches")) };
}

test("the clock starts desk.yml on main with the command and its slot, keeping the token off the command line", () => {
  const run = runClock("scan", ["204"]);
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /Started scan for the \d{4}-\d\d-\d\dT\d\d:\d\d:00Z slot/);
  assert.equal(run.github.length, 1);
  assert.match(
    run.github[0] ?? "",
    /https:\/\/api\.github\.com\/repos\/owner\/repo\/actions\/workflows\/desk\.yml\/dispatches/,
  );
  assert.match(
    run.github[0] ?? "",
    /\{"ref":"main","inputs":\{"command":"scan","slot":"\d{4}-\d\d-\d\dT\d\d:\d\d:00Z"\}\}/,
  );
  assert.match(run.log, new RegExp(`CONFIG: header = "Authorization: Bearer ${SECRET}"`));
  for (const line of run.args) assert.ok(!line.includes(SECRET), "never in curl's arguments");
  assert.ok(!`${run.stdout}${run.stderr}`.includes(SECRET), "never printed");
});

test("the clock retries 3 times, then tells you on Telegram; a bad token is not retried", () => {
  const blip = runClock("intraday", ["502", "000", "204"]);
  assert.equal(blip.status, 0, "a blip, then it went");
  assert.equal(blip.github.length, 3);

  const down = runClock("review", ["500", "500", "500", "500"]);
  assert.equal(down.status, 1);
  assert.equal(down.github.length, 4, "one try and three retries");
  const telegram = down.args.filter((a) => a.includes("chat_id=42"));
  assert.equal(telegram.length, 1);
  assert.match(
    telegram[0] ?? "",
    /text=\[Desk clock\] The review run for .* did not start\. GitHub said 500\./,
  );
  assert.ok(!down.args.some((a) => a.includes(BOT)), "the bot token stays off the command line too");
  assert.ok(
    !`${down.stdout}${down.stderr}`.includes(SECRET) && !`${down.stdout}${down.stderr}`.includes(BOT),
  );

  const expired = runClock("futures", ["401"]);
  assert.equal(expired.status, 1);
  assert.equal(expired.github.length, 1, "401 is not retried");
  assert.match(expired.log, /the dispatch token is wrong or expired/);
});

test("the clock starts the tap check, the weekly league and the lab by their desk.yml commands", () => {
  for (const [name, command] of [
    ["check", "telegram check"],
    ["weekly", "weekly"],
    ["lab", "lab"],
  ]) {
    const run = runClock(name ?? "", ["204"]);
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.github[0] ?? "", new RegExp(`"inputs":\\{"command":"${command}","slot":`));
  }
});

test("the clock refuses a command it doesn't start", () => {
  const run = spawnSync("bash", [join(cloud, "desk-clock.sh"), "status"], { encoding: "utf8" });
  assert.equal(run.status, 2);
  const syntax = spawnSync("bash", ["-n", join(cloud, "desk-clock.sh")], { encoding: "utf8" });
  assert.equal(syntax.status, 0, syntax.stderr);
});

test("the bridge heartbeat retries its Telegram warning and keeps the bot token off the command line", () => {
  const dir = mkdtempSync(join(tmpdir(), "heartbeat-"));
  const calls = join(dir, "calls.log");
  const fake = (name: string, body: string) => {
    writeFileSync(join(dir, name), `#!/usr/bin/env bash\n${body}\n`);
    chmodSync(join(dir, name), 0o755);
  };
  // A weekday at 10:00 New York time, with the bridge down.
  fake("date", 'case "$*" in *%u*) echo 3 ;; *%H%M*) echo 1000 ;; *) /bin/date "$@" ;; esac');
  fake("systemctl", "exit 3");
  fake("docker", 'case "$*" in *unhealthy*) ;; *) echo abc123 ;; esac');
  fake("journalctl", "exit 0");
  fake("curl", `{ echo "ARGS: $*"; echo "CONFIG: $(cat)"; } >> "${calls}"`);
  writeFileSync(join(dir, "env"), `BRIDGE_TELEGRAM_BOT_TOKEN=${BOT}\nTELEGRAM_CHAT_ID=42\n`);
  try {
    const run = spawnSync("bash", [join(cloud, "heartbeat.sh")], {
      env: { PATH: `${dir}:${process.env.PATH}`, DESK_HEARTBEAT_ENV_FILE: join(dir, "env") },
      encoding: "utf8",
    });
    assert.equal(run.status, 0, run.stderr);
    const log = readFileSync(calls, "utf8");
    const args = log.split("\n").filter((l) => l.startsWith("ARGS: "));
    assert.equal(args.length, 1);
    assert.match(args[0] ?? "", /--retry 3/);
    assert.match(args[0] ?? "", /text=\[IBKR bridge server\] WARNING: the bridge is not running/);
    assert.ok(!(args[0] ?? "").includes(BOT), "the bot token is not in curl's arguments");
    assert.match(log, new RegExp(`CONFIG: url = "https://api.telegram.org/bot${BOT}/sendMessage"`));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
