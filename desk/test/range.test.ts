import assert from "node:assert/strict";
import { test } from "node:test";
import { calibration, likelyRange, rangeLine } from "../src/engine/range.ts";
import { series } from "./helpers.ts";

// A stock that wiggles 3% either way around a flat line.
const wiggle = series(300, (i) => 100 * (1 + 0.03 * Math.sin(i / 2)));

test("the likely range brackets the last close", () => {
  const r = likelyRange(wiggle, 5);
  assert.ok(r);
  const close = wiggle.at(-1)?.close as number;
  assert.ok(r.low < close && close < r.high, `${r.low} < ${close} < ${r.high}`);
  assert.ok(r.high / r.low < 1.15, "a 3% wiggle gives a narrow range");
});

test("no range without enough history", () => {
  assert.equal(likelyRange(wiggle.slice(0, 30), 5), null);
});

test("ranges use only the bars before them", () => {
  const cut = 200;
  const before = likelyRange(wiggle, 5, cut);
  // Changing everything after the cut must not move a range drawn at the cut.
  const changed = [...wiggle.slice(0, cut + 1), ...series(99, () => 500)];
  assert.deepEqual(likelyRange(changed, 5, cut), before);
});

test("past ranges held most of the time on a steady stock", () => {
  const c = calibration(wiggle, 5);
  assert.ok(c && c.tries >= 10);
  assert.ok(c.hits / c.tries >= 0.6, `${c.hits}/${c.tries}`);
});

test("the alert line names a far target as a stretch", () => {
  const close = wiggle.at(-1)?.close as number;
  const near = rangeLine({ side: "long", target1: close * 1.01 }, wiggle);
  assert.ok(near?.startsWith("Likely range (80% of its past moves): 5d $"));
  if (!near) return;
  assert.ok(near.includes("20d $") && near.includes("held "));
  // A year of prices checks the 60-day range only a few times: no hit rate from so few.
  assert.match(near, /60d \$[\d.]+-\$[\d.]+(,|;|$)/);
  assert.doesNotMatch(near, /60d \$[\d.]+-\$[\d.]+ \(held/);
  assert.ok(!near.includes("stretch"));
  const far = rangeLine({ side: "long", target1: close * 1.5 }, wiggle);
  assert.ok(far?.includes("beyond even the 5-day range"));
  const farShort = rangeLine({ side: "short", target1: close * 0.5 }, wiggle);
  assert.ok(farShort?.includes("beyond even the 5-day range"));
});
