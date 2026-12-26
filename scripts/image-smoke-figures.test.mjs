import { strict as assert } from "node:assert";
import { test } from "node:test";
import { disagreement } from "./image-smoke-figures.mjs";

const MiB = 1024 * 1024;
const SEEN = Date.parse("2026-01-01T00:01:02Z");
// One reading of docker stats, so many seconds before the copy's row was seen.
const reading = (ago, mib, cpu = 99.9) => ({ at: SEEN - ago * 1000, cpu, memory: mib * MiB });
const copy = (mib, cpu = 0.999) => ({ mem_peak: mib * MiB, cpu_used: cpu, cpu_allowed: 1 });

// The figures are measured ones: the app holds about 420 MiB under load, then lets go of about 110.
const ROWS = [
  ["a release between two reports", copy(306), [reading(32, 418), reading(3, 305), reading(1, 305)], null],
  ["a release between two readings", copy(306), [reading(3, 418), reading(1, 305)], null],
  [
    "docker's 422 MiB against the copy's 306",
    copy(306),
    [reading(3, 422), reading(1, 422)],
    /^memory differs/,
  ],
  ["a copy far above docker", copy(422), [reading(1, 305)], /^memory differs/],
  ["processor time 15 points apart", copy(305, 0.84), [reading(1, 305)], /^processor use differs/],
  ["no reading at all", copy(305), [], /^no docker stats reading/],
  ["only readings from too long before", copy(305), [reading(6, 305)], /^no docker stats reading/],
  ["only a reading from after the row", copy(305), [reading(-1, 305)], /^no docker stats reading/],
];

for (const [name, found, readings, expected] of ROWS)
  test(name, () => {
    const said = disagreement(found, readings, SEEN);
    if (expected === null) assert.equal(said, null);
    else assert.match(said ?? "", expected);
  });

test("a failure names both figures and both times", () => {
  const said = disagreement(copy(306), [reading(1, 422)], SEEN);
  assert.match(said, /306 MiB.*2026-01-01T00:01:02\.000Z/);
  assert.match(said, /422 MiB at 2026-01-01T00:01:01\.000Z/);
});
