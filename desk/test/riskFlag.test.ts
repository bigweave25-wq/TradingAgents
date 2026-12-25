import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { parse } from "yaml";
import {
  CODE,
  comment,
  constants,
  findings,
  GUARDS,
  LISTED,
  MARKER,
  MAX_LINES,
  SETTINGS,
  settings,
  show,
} from "../../scripts/risk-flag.ts";

/** The comment that names every limit, setting or timer a pull request changes. All pull requests here are made up. */
const root = join(import.meta.dirname, "..", "..");
const read = (path: string) => readFileSync(join(root, path), "utf8");
const CONFIG = "desk/config/desk.json";
const TS = "desk/src/flow/made-up.ts";
const PY = "desk/quant/made_up.py";
const JOB = ".github/workflows/some.yml";
const names = (path: string, before: string | null, after: string | null) =>
  findings([{ path, before, after }]);

test("every value in the real settings files is seen", () => {
  for (const path of [CONFIG, "desk/broker/settings.example.json"]) {
    assert.match(path, SETTINGS);
    const text = read(path);
    const whole = JSON.parse(text) as Record<string, unknown>;
    let seen = 0;
    const each = (at: Record<string, unknown>, name: string) => {
      for (const [k, v] of Object.entries(at)) {
        if (typeof v === "object" && v !== null && !Array.isArray(v)) {
          each(v as Record<string, unknown>, `${name}${k}.`);
          continue;
        }
        at[k] = "made up";
        const found = names(path, text, JSON.stringify(whole));
        at[k] = v;
        assert.equal(found.length, 1, `${name}${k}`);
        assert.ok(found[0]?.includes(`\`${name}${k}\``), found[0]);
        seen++;
      }
    };
    each(whole, "");
    assert.ok(seen > 10, path);
  }
});

test("every limit held by limits.test.ts is one the flag can name", () => {
  const held = [...read("desk/test/limits.test.ts").matchAll(/^ {2}"([\w.]+)":/gm)].map(
    (m) => m[1] as string,
  );
  assert.ok(held.length > 25);
  const seen = settings(read(CONFIG));
  for (const name of held) assert.ok(seen.has(name), name);
  for (const [path, name] of [
    ["scripts/ai-spend.ts", "DAILY_CAP_USD"],
    ["desk/src/flow/record.ts", "MIN_GRADED"],
    ["desk/src/flow/freeze.ts", "FREEZE_DEFAULT_DAYS"],
    ["desk/src/exec/ticket.ts", "DEFAULT_EXECUTION.gateTrades"],
    ["desk/src/lab/paired.ts", "PAIRED.minPairs"],
    ["desk/broker/ibkr_bridge/settings.py", "LIVE_CEILINGS.max_new_tickets_per_day"],
  ] as const) {
    assert.match(path, CODE);
    assert.ok(constants(read(path), path.endsWith(".py")).has(name), `${path} ${name}`);
  }
});

test("settings show the old and new value, and new or removed ones are named", () => {
  assert.deepEqual(names(CONFIG, '{"risk":{"most":5},"off":false}', '{"risk":{"most":10},"on":[1,2]}'), [
    `**Setting:** \`risk.most\` in \`${CONFIG}\`, \`5\` → \`10\``,
    `**Setting:** \`off\` in \`${CONFIG}\`, \`false\` → removed`,
    `**New setting:** \`on\` in \`${CONFIG}\`, \`[1,2]\``,
  ]);
  assert.deepEqual(names(CONFIG, '{"a":1,"b":2}', '{\n"b": 2,\n"a": 1}'), [], "the order doesn't matter");
});

test("a file that breaks or goes is named too", () => {
  assert.match(names(CONFIG, "{}", "{")[0] ?? "", /Can't be read/);
  assert.match(names(CONFIG, "{}", null)[0] ?? "", /File removed/);
  assert.match(names(TS, "const A = 1;", null)[0] ?? "", /File removed/);
});

test("a changed number or switch in the code is named, in both languages", () => {
  const cases: [string, string, string, string][] = [
    [TS, "const MOST = 5;", "const MOST = 9;", "MOST"],
    [TS, "export const MOST: number = 60 * 60_000;", "export const MOST: number = 61 * 60_000;", "MOST"],
    [TS, "const ON = false;", "const ON = true;", "ON"],
    [TS, 'const CAP = big("100");', 'const CAP = big("900");', "CAP"],
    [TS, "const R = { a: 1, b: 2 } as const;", "const R = { a: 1, b: 3 } as const;", "R.b"],
    [TS, "const R = {\n  a: 1,\n  // note\n  b: false,\n};", "const R = {\n  a: 1,\n  b: true,\n};", "R.b"],
    [
      TS,
      "const R: Record<string, number> = {\n  a: 1,\n};",
      "const R: Record<string, number> = {\n  a: 2,\n};",
      "R.a",
    ],
    [TS, "const L = [\n  1,\n  2,\n];", "const L = [\n  1,\n  3,\n];", "L"],
    [TS, "const MOST = 5;", "const OTHER = 5;", "MOST"],
    [
      TS,
      'const U = "http://x"; const V = 1;\nconst MOST = 5;',
      'const U = "http://x"; const V = 1;\nconst MOST = 6;',
      "MOST",
    ],
    [PY, "MOST = 5", "MOST = 9", "MOST"],
    [PY, "MOST: float = 0.5  # half", "MOST: float = 0.9  # half", "MOST"],
    [PY, "ON = False", "ON = True", "ON"],
    [PY, "A, B = 1, 2", "A, B = 1, 3", "A, B"],
    [PY, 'R = {\n    "a": 1,\n    "b": 2,\n}', 'R = {\n    "a": 1,\n    "b": 3,\n}', "R.b"],
    [PY, "MOST = 5", "MOST = 5\nMOST = 9", "MOST"],
    [PY, "MOST = 5", "MOST = 5\nMOST += 9", "MOST"],
  ];
  for (const [path, before, after, name] of cases) {
    const found = names(path, before, after);
    assert.equal(found.length, 1, `${after}: ${found.join(" | ")}`);
    assert.ok(found[0]?.includes(`\`${name}\``), found[0]);
  }
});

test("a name set twice keeps both values", () => {
  assert.equal(constants("MOST = 5\nMOST = 9", true).get("MOST"), "5 then 9");
});

test("words, comments, layout and new names in the code are not", () => {
  for (const [path, before, after] of [
    [TS, 'const NAME = "a";\nconst MOST = 5;', 'const NAME = "b";\nconst MOST = 5; // five'],
    [TS, "const MOST = 5;", "const MOST = 5;\nconst NEW = 7;"],
    [TS, "const R = { a: 1, b: 2 };", "/* why 3 */\nconst R = {\n  a: 1, // one\n  b: 2,\n};"],
    [
      TS,
      "const count = 1;\nconst F = () => {\n  g();\n};",
      "const count = 2;\nconst F = () => {\n  h();\n};",
    ],
    [PY, 'NAME = "a"\nMOST = 5', 'NAME = "b"\nMOST = 5  # five'],
    [PY, "def f():\n    return 1", "def f():\n    return 2"],
    ["README.md", "MOST = 5", "MOST = 6"],
    ["desk/quant/tests/test_x.py", "MOST = 5", "MOST = 6"],
    ["desk/test/x.test.ts", "const MOST = 5;", "const MOST = 6;"],
  ] as const)
    assert.deepEqual(names(path, before, after), [], after);
});

test("two long values that look alike are still named", () => {
  const long = `const BIG = [${"1, ".repeat(60)}`;
  assert.match(names(TS, `${long}2];`, `${long}3];`)[0] ?? "", /too long to show/);
});

test("the limits and settings in a brand-new file are named, after every change", () => {
  const NEW = "desk/config/made-up.json";
  assert.deepEqual(names(TS, null, 'const MOST = 5;\nconst R = { on: true };\nconst N = "a";\nlet c = 1;'), [
    `**New file:** \`${TS}\`, with \`MOST = 5\`, \`R.on = true\``,
  ]);
  assert.deepEqual(names(PY, null, 'MOST = 5  # five\nNAME = "a"'), [
    `**New file:** \`${PY}\`, with \`MOST = 5\``,
  ]);
  assert.deepEqual(names(NEW, null, '{"risk":{"most":5},"off":false}'), [
    `**New file:** \`${NEW}\`, with \`risk.most = 5\`, \`off = false\``,
  ]);
  assert.match(names(NEW, '{"most":5}', '{"most":9}')[0] ?? "", /`5` → `9`/, "and its later changes too");
  assert.match(names(NEW, null, "{")[0] ?? "", /Can't be read/);
  for (const [path, text] of [
    [TS, 'const NAME = "a";'],
    [NEW, "{}"],
    ["README.md", "MOST = 5"],
    ["desk/test/x.test.ts", "const MOST = 5;"],
  ] as const)
    assert.deepEqual(names(path, null, text), [], path);
  const lines = Array.from({ length: LISTED + 2 }, (_, i) => `const A${i} = ${i};`).join("\n");
  const last = LISTED - 1;
  assert.ok(names(TS, null, lines)[0]?.includes(`\`A${last} = ${last}\` and 2 more`));
  const nasty = names(NEW, null, JSON.stringify({ a: "x` @someone\n# big" }))[0] ?? "";
  assert.equal(nasty.split("`").length - 1, 4);
  assert.doesNotMatch(nasty, /\n/);
  const both = findings([
    { path: TS, before: null, after: "const A = 1;" },
    { path: CONFIG, before: '{"a":1}', after: '{"a":2}' },
  ]);
  assert.match(both[0] ?? "", /`1` → `2`/);
  assert.match(both[1] ?? "", /New file/);
});

test("timers that come, go or are commented out are named, and so is any other change to an automatic job", () => {
  const old = "on:\n  schedule:\n    - cron: \"23 1 * * *\"   # evening\n    - cron: '5 2 * * 1'\n";
  const moved = names(JOB, old, old.replace("23 1", "0 1"));
  assert.equal(moved.length, 2);
  assert.match(moved[0] ?? "", /Timer removed:\*\* `23 1 \* \* \*`/);
  assert.match(moved[1] ?? "", /Timer added:\*\* `0 1 \* \* \*`/);
  assert.equal(names(JOB, null, old).length, 2);
  assert.equal(names(JOB, old, null).length, 2);
  const off = names(JOB, old, old.replace('- cron: "23', '# - cron: "23'));
  assert.equal(off.length, 1);
  assert.match(off[0] ?? "", /Timer removed/);
  assert.match(names(JOB, "on:\n", "on:\n  - cron: 1 2 * * *\n")[0] ?? "", /Timer added/);
  assert.match(
    names(JOB, old, `${old}permissions: write-all\n`)[0] ?? "",
    /Automatic job changed.*with the same timers/,
  );
  assert.match(names(".github/workflows/risk-flag.yml", "a", "b")[0] ?? "", /Automatic job changed/);
});

test("a new timer doesn't hide another change to the same job", () => {
  const old = 'on:\n  schedule:\n    - cron: "23 1 * * *"\n';
  const found = names(JOB, old, `${old.replace("23 1", "0 1")}permissions: write-all\n`);
  assert.equal(found.length, 3);
  assert.match(found[2] ?? "", /Automatic job changed.*in more than its timers/);
});

test("the real timers of the desk are all seen", () => {
  const text = read(".github/workflows/desk.yml");
  const on = (parse(text) as { on: { schedule: { cron: string }[] } }).on.schedule.map((s) => s.cron);
  const found = names(".github/workflows/desk.yml", text, text.replace(/^\s*- cron:.*\n/gm, ""));
  assert.equal(found.length, new Set(on).size);
  for (const cron of on)
    assert.ok(
      found.some((f) => f.includes(`\`${cron}\``)),
      cron,
    );
});

test("a change to a safety check, the written rules or this flag is named", () => {
  for (const path of Object.keys(GUARDS)) {
    assert.ok(existsSync(join(root, path)), path);
    assert.match(names(path, "a", "b").at(-1) ?? "", /Safety check changed/);
  }
  for (const path of [
    "desk/test/limits.test.ts",
    ".claude/settings.json",
    "scripts/risk-flag.ts",
    "AI_TEAM.md",
  ])
    assert.ok(path in GUARDS, path);
  assert.deepEqual(names("constructor", "a", "b"), []);
});

test("the comment: none when there is nothing, cut when it is long, and nothing in it can act", () => {
  assert.equal(comment([]), "");
  const long = comment(Array.from({ length: MAX_LINES + 3 }, (_, i) => `**Setting:** ${i}`));
  assert.match(long, /and 3 more/);
  assert.equal(long.split("**Setting:**").length - 1, MAX_LINES);
  const nasty =
    names(CONFIG, '{"a":1}', JSON.stringify({ a: "x` @someone [a](http://b) <img>\n# big" }))[0] ?? "";
  assert.equal(nasty.split("`").length - 1, 8);
  assert.doesNotMatch(nasty, /\n/);
  assert.ok(show("y".repeat(5000)).length < 90);
  assert.equal(show("a\n# b"), "`a # b`");
});

/** The whole script on a small made-up repository, with a stand-in for GitHub. */
function madeUp(t: { after(fn: () => void): void }) {
  const dir = mkdtempSync(join(tmpdir(), "risk-flag-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args: string[]) =>
    execFileSync(
      "git",
      ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args],
      { cwd: dir, stdio: "pipe" },
    );
  const commit = (files: Record<string, string>) => {
    for (const [name, text] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, name)), { recursive: true });
      writeFileSync(join(dir, name), text);
    }
    git("add", "-A");
    git("commit", "-q", "-m", "x");
  };
  git("init", "-q", "-b", "main");
  commit({ [CONFIG]: '{"most": 5, "other": 1}', "README.md": "a" });
  git("checkout", "-q", "-b", "change");
  const tools = join(dir, ".git", "tools");
  mkdirSync(tools);
  const go = (o: { post?: boolean; comments?: unknown[]; fail?: string } = {}) => {
    const sent = join(tools, "sent");
    rmSync(sent, { force: true });
    writeFileSync(join(tools, "pages"), JSON.stringify([o.comments ?? []]));
    writeFileSync(
      join(tools, "gh"),
      `#!/bin/bash\n${o.fail ? `[[ "$*" == *${o.fail}* ]] && exit 1\n` : ""}if [[ "$*" == *--input* ]]; then { echo "$*"; cat; } > "${sent}"; else cat "${join(tools, "pages")}"; fi\n`,
    );
    chmodSync(join(tools, "gh"), 0o755);
    const args = [
      "--disable-warning=ExperimentalWarning",
      join(root, "scripts/risk-flag.ts"),
      "main",
      "change",
    ];
    const r = spawnSync(process.execPath, o.post ? [...args, "--post", "7"] : args, {
      cwd: dir,
      env: { ...process.env, PATH: `${tools}:${process.env.PATH}`, REPO: "o/r" },
      encoding: "utf8",
    });
    const [call = "", ...rest] = existsSync(sent) ? readFileSync(sent, "utf8").split("\n") : [];
    return { ...r, call, body: rest.length ? (JSON.parse(rest.join("\n")) as { body: string }).body : "" };
  };
  return { dir, git, commit, go };
}
const mine = { id: 3, user: { login: "github-actions[bot]" }, body: `${MARKER}\nold` };
const theirs = { id: 2, user: { login: "someone" }, body: `${MARKER}\nold` };
const quoting = { id: 1, user: { login: "github-actions[bot]" }, body: `a review that quotes ${MARKER}` };

test("a change is posted as one comment, and a later push updates that same one", (t) => {
  const repo = madeUp(t);
  repo.commit({ [CONFIG]: '{"most": 9, "other": 1}' });
  const first = repo.go({ post: true, comments: [quoting, theirs] });
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stdout, /`5` → `9`/);
  assert.equal(first.call, "api -X POST repos/o/r/issues/7/comments --input -");
  assert.match(first.body, /`5` → `9`/);
  const later = repo.go({ post: true, comments: [quoting, theirs, mine] });
  assert.equal(later.call, "api -X PATCH repos/o/r/issues/comments/3 --input -");
  for (const step of ["--paginate", "--input"])
    assert.notEqual(repo.go({ post: true, fail: step }).status, 0, `a check that failed at ${step} fails`);
});

test("nothing named posts nothing, unless an old comment is now wrong", (t) => {
  const repo = madeUp(t);
  repo.commit({ "README.md": "b" });
  const quiet = repo.go({ post: true });
  assert.match(quiet.stdout, /No named limit/);
  assert.equal(quiet.call, "");
  assert.match(repo.go({ post: true, comments: [mine] }).body, /no longer changes/);
});

test("what main changed meanwhile is not blamed on the pull request, and a renamed file counts as removed", (t) => {
  const repo = madeUp(t);
  repo.commit({ "README.md": "b" });
  repo.git("checkout", "-q", "main");
  repo.commit({ [CONFIG]: '{"most": 7, "other": 1}' });
  assert.match(repo.go().stdout, /No named limit/);
  repo.git("checkout", "-q", "change");
  repo.git("mv", CONFIG, "elsewhere.json");
  repo.commit({});
  assert.match(repo.go().stdout, /File removed/);
  repo.commit({ [TS]: "const MOST = 5;" });
  assert.match(repo.go().stdout, /New file:.*MOST = 5/);
});

test("risk-flag.yml runs main's own copy, reads code, writes one comment, and shows red when it fails", () => {
  const text = read(".github/workflows/risk-flag.yml");
  const w = parse(text) as {
    on: Record<string, { types: string[] }>;
    permissions: Record<string, string>;
    jobs: Record<string, { if: string; permissions?: unknown; steps: Record<string, unknown>[] }>;
  };
  // pull_request_target never starts here: GitHub blocks it by default in public repositories.
  assert.deepEqual(w.on, {
    pull_request: { types: ["opened", "synchronize", "reopened", "ready_for_review"] },
  });
  assert.deepEqual(w.permissions, { contents: "read", "pull-requests": "write" });
  assert.deepEqual(Object.keys(w.jobs), ["flag"]);
  const job = w.jobs.flag;
  assert.equal(job?.permissions, undefined);
  assert.equal(job?.if, "github.event.pull_request.head.repo.full_name == github.repository");
  const steps = job?.steps ?? [];
  assert.deepEqual(steps[0]?.with, {
    ref: `\${{ github.event.repository.default_branch }}`,
    "fetch-depth": 0,
    "persist-credentials": false,
  });
  for (const s of steps) if (s.uses) assert.match(String(s.uses), /^actions\/[\w-]+@[0-9a-f]{40}$/);
  const last = steps.at(-1);
  assert.equal(last?.shell, "bash");
  assert.equal(
    last?.run,
    'node --disable-warning=ExperimentalWarning scripts/risk-flag.ts HEAD "$HEAD" --post "$PR" | tee -a "$GITHUB_STEP_SUMMARY"',
  );
  assert.equal(steps.filter((s) => s.run).length, 1);
  assert.doesNotMatch(text, /secrets\.|continue-on-error/);
});

test("no job waits for an event that GitHub blocks in a public repository", () => {
  const dir = ".github/workflows";
  const files = readdirSync(join(root, dir)).filter((f) => /\.ya?ml$/.test(f));
  assert.ok(files.length > 5);
  for (const f of files) {
    const on = (parse(read(`${dir}/${f}`)) as { on: unknown }).on;
    const events = typeof on === "string" ? [on] : Array.isArray(on) ? on : Object.keys(on as object);
    assert.ok(!events.includes("pull_request_target"), f);
  }
});
