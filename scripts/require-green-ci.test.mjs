import { strict as assert } from "node:assert";
import { test } from "node:test";
import { conclude, requireGreen } from "./require-green-ci.mjs";

const MINUTE = 60_000;
const run = (conclusion, extra = {}) => ({
  name: "ci",
  app: { slug: "github-actions" },
  status: conclusion ? "completed" : "in_progress",
  conclusion,
  ...extra,
});
const OTHER_APP = run("success", { app: { slug: "some-other-app" } });
const PICTURES = run("success", { name: "ci (pictures)" });

// Each answer is what one read of the commit's check runs returns; the last one repeats.
async function judged(answers, wait = true) {
  let now = 0;
  const paths = [];
  const lines = [];
  const green = await requireGreen({
    repository: "owner-1/repository-1",
    sha: "a".repeat(40),
    wait,
    api: (path) => {
      paths.push(path);
      const answer = answers[Math.min(paths.length, answers.length) - 1];
      if (answer instanceof Error) throw answer;
      return { check_runs: answer };
    },
    now: () => now,
    sleep: async (ms) => {
      now += ms;
    },
    log: (line) => lines.push(line),
  });
  return { green, paths, minutes: now / MINUTE, lines };
}

const AT_ONCE = [
  ["a success alone", [run("success")], true],
  ["a success and one still running", [run("success"), run(null)], true],
  ["a success and a failed one", [run("success"), run("failure")], false],
  ["a failed one and one still running", [run("failure"), run(null)], false],
  ["a cancelled run", [run("cancelled")], false],
  ["a run that timed out", [run("timed_out")], false],
  ["a skipped run", [run("skipped")], false],
  ["a neutral run", [run("neutral")], false],
];

for (const [title, runs, expected] of AT_ONCE) {
  test(`the release guard answers at once: ${title}`, async () => {
    const found = await judged([runs]);
    assert.equal(found.green, expected);
    assert.equal(found.paths.length, 1);
    assert.equal(found.lines.length, 1, "the answer is in the run log");
  });
}

const NEVER_REPORTED = [
  ["no check run", []],
  ["a run still going", [run(null)]],
  ["a `ci` of another app", [OTHER_APP]],
  ["a picture run only", [PICTURES]],
  ["an early run only", [run("success", { name: "early run, not the gate" })]],
];

for (const [title, runs] of NEVER_REPORTED) {
  test(`the release guard waits an hour and then refuses: ${title}`, async () => {
    const found = await judged([runs]);
    assert.equal(found.green, false);
    assert.equal(found.minutes, 60);
  });

  test(`without waiting the guard refuses at once: ${title}`, async () => {
    const found = await judged([runs], false);
    assert.equal(found.green, false);
    assert.equal(found.paths.length, 1);
  });
}

test("the release guard goes on once the run that was missing ends green", async () => {
  const found = await judged([[], [run(null)], [run("success")]]);
  assert.equal(found.green, true);
  assert.equal(found.paths.length, 3);
});

const UNREAD = new Error("the API did not answer");
// 121 reads fit in the hour: one at once and one every 30 seconds.
const LAST_READ_FAILS = [...Array(120).fill([]), UNREAD];

const FAILED_READS = [
  ["one failed read and then a success", [UNREAD, [run("success")]], true],
  ["every read fails", [UNREAD], false],
  ["the last read before the deadline fails", LAST_READ_FAILS, false],
];

for (const [title, answers, expected] of FAILED_READS) {
  test(`a waiting guard takes a failed read as no answer yet: ${title}`, async () => {
    const found = await judged(answers);
    assert.equal(found.green, expected);
    assert.equal(found.paths.length, expected ? 2 : 121);
    assert.ok(
      found.lines.some((line) => line.includes(UNREAD.message)),
      "the failed read is not in the run log",
    );
  });
}

test("without waiting a failed read fails the guard", async () => {
  await assert.rejects(judged([UNREAD], false), UNREAD);
});

const NOTICE = "::notice::no green ci run on this commit, so nothing is built from it";
const CONCLUSIONS = [
  ["green while waiting", true, true, { code: 0, output: "green=true", notice: null }],
  ["not green while waiting", false, true, { code: 1, output: "green=false", notice: null }],
  ["green without waiting", true, false, { code: 0, output: "green=true", notice: null }],
  ["not green without waiting", false, false, { code: 0, output: "green=false", notice: NOTICE }],
];

for (const [title, green, wait, expected] of CONCLUSIONS) {
  test(`the guard ends the step for an answer: ${title}`, () => {
    assert.deepEqual(conclude(green, wait), expected);
  });
}

test("the guard reads the check runs named ci of the released commit", async () => {
  const { paths } = await judged([[run("success")]]);
  const commit = `repos/owner-1/repository-1/commits/${"a".repeat(40)}`;
  assert.equal(paths[0], `${commit}/check-runs?check_name=ci&per_page=100`);
});
