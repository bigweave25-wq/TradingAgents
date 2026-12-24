import assert from "node:assert/strict";
import { test } from "node:test";
import { runHealth } from "../src/agents/chief.ts";
import { Ledger } from "../src/core/db.ts";

/** A desk that has run since Dec 1, with 15-minute scans at these New York times on Tue, Dec 22. */
function desk(scans: string[], idle: string[] = []): Ledger {
  const ledger = new Ledger(":memory:");
  const add = (kind: string, at: string, note: string) =>
    ledger.db
      .prepare("INSERT INTO runs (id, kind, started_at, finished_at, note) VALUES (?, ?, ?, ?, ?)")
      .run(`${kind}-${at}`, kind, at, at, note);
  add("scan", "2026-12-01T14:00:00.000Z", "ran");
  for (const t of scans) add("intraday", new Date(`2026-12-22T${t}:00-05:00`).toISOString(), "scanned");
  for (const t of idle)
    add("intraday", new Date(`2026-12-22T${t}:00-05:00`).toISOString(), "nothing scanned: too late");
  return ledger;
}
const quiet = (ledger: Ledger, at: string) =>
  runHealth(ledger, new Date(`2026-12-22T${at}:30-05:00`)).find((r) => r.kind === "intraday")?.missed ?? null;

test("a scan that ends a long silence says so, though the latest run is seconds old", () => {
  assert.equal(
    quiet(desk(["10:10", "10:40", "11:47"]), "11:47"),
    "the 15-minute scan was quiet for 67 minutes, from 8:40 AM to 9:47 AM MT",
  );
});

test("scans on time are all clear", () => {
  assert.equal(quiet(desk(["10:10", "10:40", "11:10"]), "11:10"), null);
  assert.equal(quiet(desk(["09:46", "10:01", "10:16"]), "10:16"), null);
});

test("a late first scan of the day is named", () => {
  assert.equal(
    quiet(desk(["11:10"]), "11:10"),
    "the first 15-minute scan of the day only came at 9:10 AM MT",
  );
});

test("a run that scanned nothing doesn't break the silence", () => {
  assert.match(quiet(desk(["10:10"], ["10:40", "11:00"]), "11:05") ?? "", /quiet for over 45 minutes/);
});

test("another job still notices a silence, and nothing is said outside the session or on a holiday", () => {
  assert.match(quiet(desk(["10:10"]), "11:30") ?? "", /quiet for over 45 minutes/);
  assert.equal(quiet(desk(["10:10"]), "16:30"), null);
  assert.equal(
    runHealth(desk([]), new Date("2026-12-25T12:00:00-05:00")).find((r) => r.kind === "intraday")?.missed,
    null,
  );
});
