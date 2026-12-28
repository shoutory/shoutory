import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { clockNotes, differences, PASSES, SUITES } from "./repeat-diff.mjs";

const vitest = (status) => ({
  testResults: [{ name: "/w/a.test.ts", assertionResults: [{ fullName: "a holds", status }] }],
});
const playwright = (status) => ({
  suites: [
    {
      title: "b.spec.ts",
      specs: [],
      suites: [
        {
          title: "b",
          specs: [{ title: "goes through", file: "b.spec.ts", tests: [{ projectName: "p", status }] }],
        },
      ],
    },
  ],
});
const DAYS = { same: "2027-03-07\n2027-03-07\n", crossed: "2027-03-07\n2027-03-08\n" };

// A folder as the download of every pass's artifact leaves it: one folder for each suite and pass.
function downloaded(t, change = () => ({})) {
  const folder = mkdtempSync(join(tmpdir(), "repeat-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  for (const suite of SUITES) {
    for (const pass of PASSES) {
      const made = suite === "integration" ? vitest("passed") : playwright("expected");
      const { report = made, days = DAYS.crossed, missing } = change(suite, pass) ?? {};
      if (missing) continue;
      const own = join(folder, `repeat-${suite}-${pass}`);
      mkdirSync(own);
      writeFileSync(join(own, "report.json"), JSON.stringify(report));
      writeFileSync(join(own, "days.txt"), days);
    }
  }
  return folder;
}

test("passes that end the same list nothing", (t) => {
  assert.deepEqual(differences(downloaded(t), { midnight: true }), []);
});

for (const [why, only, report, said] of [
  ["an integration test", "integration", vitest("failed"), /integration: .*a holds.*second failed/],
  ["a journey", "journeys-a", playwright("unexpected"), /journeys-a: .*goes through.*second unexpected/],
  ["a test one pass never ran", "integration", { testResults: [] }, /second absent/],
]) {
  test(`${why} that is not the same each time is listed`, (t) => {
    const folder = downloaded(t, (suite, pass) => (suite === only && pass === "second" ? { report } : {}));
    const found = differences(folder, { midnight: true });
    assert.equal(found.length, 1, found.join("\n"));
    assert.match(found[0], said);
  });
}

test("a pass with no report is named, not taken for a clean one", (t) => {
  const folder = downloaded(t, (suite, pass) => ({ missing: suite === "journeys-b" && pass === "first" }));
  assert.deepEqual(differences(folder, { midnight: true }), ["journeys-b: the first pass left no report"]);
});

test("a midnight pass that crossed no midnight is named, where one is asked for", (t) => {
  const folder = downloaded(t, () => ({ days: DAYS.same }));
  assert.equal(differences(folder, { midnight: true }).length, SUITES.length);
  assert.deepEqual(differences(folder, { midnight: false }), []);
});

test("a midnight pass that set its clock is noted, and is no difference", (t) => {
  const folder = downloaded(t);
  assert.deepEqual(clockNotes(folder), []);
  writeFileSync(join(folder, "repeat-journeys-a-midnight", "clock.txt"), "clock set\n");
  assert.deepEqual(clockNotes(folder), ["journeys-a: the midnight pass ran with its clock set"]);
  assert.deepEqual(differences(folder, { midnight: true }), []);
});
