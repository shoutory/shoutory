import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { judge } from "../../../../scripts/ci-aggregate.mjs";

const script = fileURLToPath(new URL("../../../../scripts/ci-aggregate.mjs", import.meta.url));

const done = (result, placeholder) => ({ result, outputs: { placeholder } });
const ran = (outcome, placeholder) => ({ outcome, outputs: placeholder ? { placeholder } : {} });
const joined = (result, checks) => ({ result, outputs: { checks: JSON.stringify(checks) } });

const CASES = [
  ["every job succeeded", { a: done("success", ""), b: done("success", "") }, ["b"], 0],
  ["a job failed", { a: done("success", ""), b: done("failure", "") }, [], 1],
  ["a job was skipped", { a: done("skipped", "") }, [], 1],
  ["a job was cancelled", { a: done("cancelled", "") }, [], 1],
  ["a listed placeholder reported", { a: done("success", "true") }, ["a"], 0],
  ["a job not listed reported a placeholder", { a: done("success", "true") }, ["b"], 1],
  ["a joined job whose steps all passed", { tests: joined("success", { x: ran("success") }) }, [], 0],
  [
    "a red step in a job that looks green",
    { tests: joined("success", { x: ran("success"), y: ran("failure") }) },
    [],
    1,
  ],
  ["a skipped step", { tests: joined("success", { x: ran("skipped") }) }, [], 1],
  ["a red step and its red job", { tests: joined("failure", { x: ran("failure") }) }, [], 2],
  [
    "a listed placeholder step",
    { tests: joined("success", { upgrade: ran("success", "true") }) },
    ["upgrade"],
    0,
  ],
  ["a step placeholder not listed", { tests: joined("success", { x: ran("success", "true") }) }, ["y"], 1],
  ["a joined job with no step list", { static: done("success", "") }, [], 1],
  ["a joined job with an empty step list", { security: joined("success", {}) }, [], 1],
  [
    "a joined job with an unreadable step list",
    { tests: { result: "success", outputs: { checks: "{" } } },
    [],
    1,
  ],
];

for (const [title, needs, listed, problems] of CASES) {
  test(`the aggregate judges: ${title}`, () => {
    assert.equal(judge(needs, listed).length, problems);
  });
}

// An early run leaves out the browser jobs, and nothing else may be missing from it.
const EARLY_CASES = [
  ["its browser jobs were left out", { e2e: done("skipped"), a: done("success", "") }, 0],
  ["a browser job failed all the same", { e2e: done("failure") }, 1],
  ["a browser job was cancelled", { e2e: done("cancelled") }, 1],
  ["another job was skipped", { e2e: done("skipped"), a: done("skipped") }, 1],
  ["nothing but the browser jobs is listed", { e2e: done("skipped") }, 1],
];

for (const [title, needs, problems] of EARLY_CASES) {
  test(`the aggregate judges an early run: ${title}`, () => {
    assert.equal(judge(needs, [], { early: true }).length, problems);
  });
}

test("only an early run may leave out the browser jobs, and its summary says what it is", () => {
  const needs = { e2e: done("skipped"), a: done("success", "") };
  const dir = mkdtempSync(join(tmpdir(), "summary-"));
  try {
    const run = (early) => {
      const summary = join(dir, `${early}.md`);
      const env = { ...process.env, NEEDS: JSON.stringify(needs), GITHUB_STEP_SUMMARY: summary };
      const { status } = spawnSync(process.execPath, [script], { env: { ...env, EARLY_RUN: early } });
      return [status, readFileSync(summary, "utf8")];
    };
    assert.equal(run("false")[0], 1);
    assert.equal(run("")[0], 1);
    const [status, summary] = run("true");
    assert.equal(status, 0);
    assert.match(summary, /early run, not the gate/);
    assert.doesNotMatch(summary, /every check passed/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a red step is named by its job and its own name", () => {
  const needs = { tests: joined("success", { build: ran("failure") }) };
  assert.deepEqual(judge(needs, []), ["tests/build: failure"]);
});

test("the problems are written to the run summary", () => {
  const dir = mkdtempSync(join(tmpdir(), "summary-"));
  try {
    const summary = join(dir, "summary.md");
    const needs = { tests: joined("success", { build: ran("failure") }) };
    const run = spawnSync(process.execPath, [script], {
      env: { ...process.env, NEEDS: JSON.stringify(needs), GITHUB_STEP_SUMMARY: summary },
      encoding: "utf8",
    });
    assert.equal(run.status, 1);
    assert.match(readFileSync(summary, "utf8"), /tests\/build: failure/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
