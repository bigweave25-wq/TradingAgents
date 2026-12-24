import assert from "node:assert/strict";
import { test } from "node:test";
import { Ledger } from "../src/core/db.ts";
import { GuardError } from "../src/core/guard.ts";
import { alpacaMinutes, type MinuteBarsProvider, patient, remembered } from "../src/data/alpaca.ts";
import { missedWaits, saveMissedWaits } from "../src/flow/waitOpen.ts";

const KEYS = { keyId: "k", secret: "s" };
const DAY = "2026-12-22";
const ok = () =>
  new Response(JSON.stringify({ bars: [{ t: `${DAY}T14:30:00Z`, o: 1, h: 2, l: 1, c: 2 }] }), {
    status: 200,
  });
const busy = (after?: string) =>
  new Response("", { status: 429, headers: after ? { "Retry-After": after } : {} });

test("evening minute prices wait out a busy minute instead of being lost", async () => {
  const waits: number[] = [];
  const answers = [busy("7"), busy(), ok()];
  const get = patient(
    async () => answers.shift() as Response,
    async (ms) => void waits.push(ms),
  );
  const bars = await alpacaMinutes(KEYS, get).minuteBars("AAA", DAY);
  assert.equal(bars.length, 1);
  assert.deepEqual(waits, [7000, 8000], "the server's own wait first, then a growing one");
});

test("a whole evening's grading gets every price from a server that allows 200 calls a minute", async () => {
  let clock = 0;
  let calls: number[] = [];
  const get = async () => {
    calls = calls.filter((t) => clock - t < 60_000);
    if (calls.length >= 200) return busy();
    calls.push(clock);
    clock += 60;
    return ok();
  };
  const minutes = alpacaMinutes(
    KEYS,
    patient(get, async (ms) => {
      clock += ms;
    }),
  );
  let lost = 0;
  for (let i = 0; i < 740; i++) await minutes.minuteBars(`S${i}`, DAY).catch(() => lost++);
  assert.equal(lost, 0);
  assert.ok(clock < 6 * 60_000, `took ${clock / 1000}s`);
});

test("patience runs out: a server that never recovers fails fast after a few minutes", async () => {
  let waited = 0;
  const get = patient(
    async () => busy("60"),
    async (ms) => {
      waited += ms;
    },
  );
  for (let i = 0; i < 20; i++) assert.equal((await get("https://data.alpaca.markets/x")).status, 429);
  assert.equal(waited, 5 * 60_000);
});

test("a guard refusal is never retried", async () => {
  let calls = 0;
  const get = patient(
    async () => {
      calls++;
      throw new GuardError("no");
    },
    async () => assert.fail("must not wait"),
  );
  await assert.rejects(get("https://example.com"), GuardError);
  assert.equal(calls, 1);
});

test("one finished session is asked for once, and an empty answer again", async () => {
  let calls = 0;
  let bars: Awaited<ReturnType<MinuteBarsProvider["minuteBars"]>> = [];
  const source = remembered({
    name: "fake",
    minuteBars: async () => {
      calls++;
      return bars;
    },
  });
  await source.minuteBars("AAA", DAY);
  bars = [{ t: `${DAY}T14:30:00Z`, open: 1, high: 1, low: 1, close: 1 }];
  await source.minuteBars("AAA", DAY);
  await source.minuteBars("AAA", DAY);
  assert.equal(calls, 2);
  await source.minuteBars("AAA", "2026-12-23");
  assert.equal(calls, 3);
});

test("a trade without prices stays owed to the wait test for a week", () => {
  const ledger = new Ledger(":memory:");
  assert.deepEqual(missedWaits(ledger), {});
  saveMissedWaits(ledger, { new: "2026-12-22", old: "2026-12-10" }, new Date("2026-12-23T22:00:00Z"));
  assert.deepEqual(missedWaits(ledger), { new: "2026-12-22" });
  ledger.setState("waitopen:missed", "not json");
  assert.deepEqual(missedWaits(ledger), {});
});
