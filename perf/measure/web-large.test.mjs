import { strict as assert } from "node:assert";
import { test } from "node:test";
import { largeRows, plantTarget, pressBoard, pressMedians, pressTimes, topUpCount } from "./web-large.mjs";

// A board as the script sees it: each element is its test id, and `movable` says whether any card offers a move.
function boardPage(movable) {
  const element = (id) => ({
    id,
    first: () => element(id),
    filter: () => element(id),
    getByTestId: element,
    waitFor: async ({ state } = {}) => {
      if (!movable && state !== "hidden") throw new Error("timed out");
    },
  });
  return { getByTestId: element };
}

async function boardPresses(movable) {
  const made = [];
  await pressBoard(boardPage(movable), async (name, target) => made.push([name, target.id]));
  return made;
}

test("the board moves a card to Draft by its menu, then opens a card", async () => {
  assert.deepEqual(await boardPresses(true), [
    ["open move menu", "board-move"],
    ["pick draft", "board-move-draft"],
    ["confirm move", "board-move-confirm"],
    ["open a card", "board-card"],
  ]);
});

test("a board with no card to move is a miss with its reason", async () => {
  await assert.rejects(boardPresses(false), /no card on the board offers a move to Draft/);
});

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

const PRESSES = [
  { name: "card", at: 100 },
  { name: "move to draft", at: 500 },
];

test("web-large press: each event counts for the press before it, and the longest is its time", () => {
  const events = [
    { start: 90, duration: 900 },
    { start: 101, duration: 120 },
    { start: 140, duration: 40 },
    { start: 501, duration: 296 },
  ];
  assert.deepEqual(pressTimes(PRESSES, events), { card: 120, "move to draft": 296 });
});

test("web-large press: one the browser reports no event for, under its 16 ms, reads 0", () => {
  assert.deepEqual(pressTimes(PRESSES, []), { card: 0, "move to draft": 0 });
});

test("web-large row: the time of each press by name, the median of the runs, is in the row's note", () => {
  const runs = [{ card: 100, "move to draft": 300 }, { card: 140 }, { card: 120, "move to draft": 280 }];
  const [row] = largeRows([{ screen: "board", locale: "en", inp: 296, presses: pressMedians(runs) }]);
  assert.equal(row.note, "presses: card 120 ms, move to draft 290 ms");
});

test("web-large row: a screen that could not be driven is a miss and says why, never dropped", () => {
  const [row] = largeRows([{ screen: "list", locale: "en", error: "no row to press" }]);
  assert.equal(row.pass, false);
  assert.equal(row.value, null);
  assert.match(row.note, /no row to press/);
});
