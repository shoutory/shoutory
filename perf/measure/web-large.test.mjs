import { strict as assert } from "node:assert";
import { test } from "node:test";
import { largeRows, plantTarget, topUpCount } from "./web-large.mjs";

const PLANT_ROWS = [
  {
    rows: [{ author: "user-1", channel: "channel-1" }],
    expected: { author: "user-1", channel: "channel-1" },
  },
  { rows: [], error: /no owner/ },
  { rows: [{ author: "user-1", channel: null }], error: /no connected channel/ },
];

for (const { rows, expected, error } of PLANT_ROWS) {
  test(`web-large plant: ${error ? `a missing value fails naming it (${error})` : "the owner and a connected channel are the plant's"}`, () => {
    if (error) assert.throws(() => plantTarget(rows, "workspace-1"), error);
    else assert.deepEqual(plantTarget(rows, "workspace-1"), expected);
  });
}

const CASES = [
  { why: "an empty range takes the whole 1,000", inRange: 0, plant: 1000 },
  { why: "the seed's own scheduled posts are counted, not planted twice", inRange: 372, plant: 628 },
  { why: "a range already at 1,000 takes none", inRange: 1000, plant: 0 },
  { why: "a range over 1,000 takes none, never a negative count", inRange: 1203, plant: 0 },
];

for (const { why, inRange, plant } of CASES) {
  test(`calendar top-up: ${why}`, () => {
    assert.equal(topUpCount(inRange), plant);
  });
}

const OUTCOMES = [
  { why: "200 ms is the limit and passes", inp: 200, pass: true },
  { why: "201 ms misses", inp: 201, pass: false },
  { why: "no INP reported is a miss with no value", inp: null, pass: false },
];

for (const { why, inp, pass } of OUTCOMES) {
  test(`web-large row: ${why}`, () => {
    const [row] = largeRows([{ screen: "board", locale: "ar", inp }]);
    assert.deepEqual(
      { name: row.name, value: row.value, limit: row.limit, pass: row.pass },
      { name: "web-large inp board ar (390)", value: inp, limit: 200, pass },
    );
  });
}

test("web-large row: a screen that could not be driven is a miss and says why, never dropped", () => {
  const [row] = largeRows([{ screen: "list", locale: "en", error: "no row to press" }]);
  assert.equal(row.pass, false);
  assert.equal(row.value, null);
  assert.match(row.note, /no row to press/);
});
