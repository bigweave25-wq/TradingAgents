import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { CHANGELOG_DIR, loadChangelog } from "../src/report/league.ts";

test("every changelog file holds one well-formed change named after its date", () => {
  const files = readdirSync(CHANGELOG_DIR);
  assert.ok(files.length > 0);
  for (const f of files) {
    assert.match(f, /^\d{4}-\d{2}-\d{2}-[a-z0-9-]+\.json$/, f);
    const e = JSON.parse(readFileSync(join(CHANGELOG_DIR, f), "utf8"));
    assert.deepEqual(Object.keys(e).sort(), ["change", "date", "what", "why"], f);
    assert.ok(f.startsWith(e.date), `${f} is dated ${e.date}`);
    assert.ok(["added", "changed", "removed"].includes(e.change), f);
    assert.ok(e.what.trim() && e.why.trim(), f);
  }
});

test("the changelog loads newest first", () => {
  const all = loadChangelog();
  assert.equal(all.length, readdirSync(CHANGELOG_DIR).length);
  for (let i = 1; i < all.length; i++)
    assert.ok((all[i - 1]?.date ?? "") >= (all[i]?.date ?? ""), "sorted by date");
});
