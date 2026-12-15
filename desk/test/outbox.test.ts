import assert from "node:assert/strict";
import { test } from "node:test";
import { chunk, MESSAGE_MAX, Outbox } from "../src/notify/outbox.ts";

test("parts go out as one message when they fit, joined by blank lines", async () => {
  const box = new Outbox();
  box.add("AAPL hit its target: +2.00R", null, "  ", "MSFT stopped out: -1.00R");
  const sent: string[] = [];
  assert.equal(await box.flush("Today's results", async (t) => sent.push(t)), true);
  assert.deepEqual(sent, ["Today's results\n\nAAPL hit its target: +2.00R\n\nMSFT stopped out: -1.00R"]);
  assert.equal(box.size, 0);
});

test("an empty outbox sends nothing", async () => {
  const sent: string[] = [];
  await new Outbox().flush("Header", async (t) => sent.push(t));
  assert.equal(sent.length, 0);
});

test("long reports split between parts, never past the limit", () => {
  const parts = Array.from({ length: 30 }, (_, i) => `${i} ${"x".repeat(400)}`);
  const msgs = chunk(parts);
  assert.ok(msgs.length > 1);
  for (const m of msgs) assert.ok(m.length <= MESSAGE_MAX);
  assert.equal(msgs.join("\n\n").split("\n\n").length, 30);
  const huge = chunk(["y".repeat(MESSAGE_MAX * 2 + 5)]);
  assert.equal(huge.length, 3);
});

test("a failed send is reported, and the rest still go", async () => {
  const box = new Outbox();
  box.add("a".repeat(3000), "b".repeat(3000));
  let n = 0;
  const ok = await box.flush("H", async () => {
    n++;
    if (n === 1) throw new Error("down");
  });
  assert.equal(ok, false);
  assert.equal(n, 2);
});
