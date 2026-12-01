import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { fullcalendarProblems } from "../../scripts/supply-chain.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");

// A lockfile that resolves any `@fullcalendar/*` or `@full-ui/*` name outside the free set fails. The set is exact names,
// so a premium package, a v6 package and a look-alike are refused; the bare word `scheduler` belongs to React.
const lock = (...names) =>
  [
    "lockfileVersion: '9.0'",
    "packages:",
    ...names.map((name) => `  '${name}@7.1.5':\n    resolution: { integrity: sha512-abc }`),
    "snapshots:",
    ...names.map((name) => `  '${name}@7.1.5': {}`),
    "",
  ].join("\n");

const FREE = ["@fullcalendar/react", "@fullcalendar/core", "@full-ui/headless-calendar"];

test("the free FullCalendar set passes", () => {
  assert.deepEqual(fullcalendarProblems(lock(...FREE)), []);
});

test("React's scheduler package is not a calendar package", () => {
  assert.deepEqual(fullcalendarProblems(lock("scheduler", ...FREE)), []);
});

for (const name of [
  "@fullcalendar/scheduler",
  "@fullcalendar/premium-common",
  "@fullcalendar/react-scheduler",
  "@fullcalendar/resource-timeline",
  "@fullcalendar/interaction",
  "@fullcalendar/daygrid",
  "@full-ui/scheduler",
  "@full-ui/headless-calendar-premium",
]) {
  test(`a lockfile that resolves ${name} fails and names it`, () => {
    const problems = fullcalendarProblems(lock(...FREE, name));
    assert.equal(problems.length, 1, problems.join("\n"));
    assert.ok(problems[0].includes(name), problems[0]);
  });
}

test("a premium package that appears only as a dependency of another package fails", () => {
  const text = `${lock(...FREE)}  other@1.0.0:\n    dependencies:\n      '@fullcalendar/scheduler': 7.1.5\n`;
  assert.equal(fullcalendarProblems(text).length, 1);
});

test("the repository's own lockfile resolves only the free set", () => {
  assert.deepEqual(fullcalendarProblems(readFileSync(join(root, "pnpm-lock.yaml"), "utf8")), []);
});
