import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { STEPS } from "../../../../scripts/verify.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const read = (file) => readFileSync(join(root, file), "utf8");
const WORKFLOW = ".github/workflows/catalog-diff.yml";
const workflow = () => parse(read(WORKFLOW));
const onlyJob = () => {
  const jobs = Object.values(workflow().jobs);
  assert.equal(jobs.length, 1, "catalog-diff.yml has one job");
  return jobs[0];
};

test("catalog-diff.yml starts only by hand, with one required ref input", () => {
  const { on } = workflow();
  assert.deepEqual(Object.keys(on), ["workflow_dispatch"]);
  const inputs = on.workflow_dispatch.inputs;
  assert.deepEqual(Object.keys(inputs), ["ref"]);
  assert.equal(inputs.ref.type, "string");
  assert.equal(inputs.ref.required, true);
});

test("catalog-diff.yml reads the ref only through the environment and runs the script on it", () => {
  const text = read(WORKFLOW);
  const uses = [...text.matchAll(/\$\{\{\s*inputs\.ref\s*\}\}/g)];
  const lines = text.split("\n").filter((line) => /\$\{\{\s*inputs\.ref\s*\}\}/.test(line));
  assert.ok(uses.length > 0, "the ref input is never read");
  for (const line of lines) {
    assert.match(line, /^\s*(CATALOG_DIFF_REF|group):/, `the ref reaches a command: ${line}`);
  }
  assert.match(text, /node scripts\/catalog-diff\.mjs "\$CATALOG_DIFF_REF"/);
});

// A step without `shell:` runs its script as `bash -e {0}` (GitHub Actions workflow syntax, jobs.<job_id>.steps[*].shell).
const HEADING = "## catalog diff: main (abc)";
for (const [exit, writesHeading, passes] of [
  [0, true, true],
  [1, true, true],
  [1, false, false],
  [2, true, false],
]) {
  const title = `exits ${exit} and ${writesHeading ? "wrote" : "wrote no"} summary heading`;
  test(`catalog-diff.yml: the compare step ${passes ? "passes" : "fails"} when the script ${title}`, () => {
    const step = onlyJob().steps.find((one) => one.name === "compare the catalogs");
    assert.ok(step?.run?.includes("node scripts/catalog-diff.mjs"), "the compare step runs the script");
    assert.match(step.run, /--summary "\$GITHUB_STEP_SUMMARY"/);
    const write = writesHeading
      ? `require('node:fs').appendFileSync(process.env.GITHUB_STEP_SUMMARY, '${HEADING}\\n');`
      : "";
    const fake = `node -e "${write} process.exit(${exit})"`;
    const script = step.run.replace("node scripts/catalog-diff.mjs", () => fake);
    const cwd = mkdtempSync(join(tmpdir(), "catalog-diff-step-"));
    try {
      const ran = spawnSync("bash", ["-e", "-c", script], {
        cwd,
        env: { ...process.env, CATALOG_DIFF_REF: "main", GITHUB_STEP_SUMMARY: "summary.md" },
        encoding: "utf8",
      });
      assert.equal(ran.error, undefined);
      assert.equal(ran.status === 0, passes, ran.stderr);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
}

test("catalog-diff.yml queues a second run of the same ref instead of cancelling the first", () => {
  const { concurrency } = workflow();
  assert.ok(concurrency, "the workflow sets no concurrency");
  assert.match(concurrency.group, /github\.workflow/);
  assert.match(concurrency.group, /inputs\.ref/);
  assert.equal(concurrency["cancel-in-progress"], false);
});

test("catalog-diff.yml grants nothing at the top, contents read to its job, and names no secret", () => {
  assert.deepEqual(workflow().permissions, {});
  assert.deepEqual(onlyJob().permissions, { contents: "read" });
  assert.doesNotMatch(read(WORKFLOW), /secrets\./);
  assert.equal(onlyJob().environment, undefined);
  assert.equal(onlyJob().needs, undefined);
});

test("every action of catalog-diff.yml is pinned by a full commit sha", () => {
  const used = onlyJob().steps.flatMap((step) => (step.uses ? [step.uses] : []));
  assert.ok(used.length > 0);
  for (const action of used) assert.match(action, /@[0-9a-f]{40}$/, `${action} is not pinned`);
});

test("catalog-diff.yml uses the PostgreSQL image that the integration job of ci.yml pins", () => {
  const ci = parse(read(".github/workflows/ci.yml"));
  const pinned = ci.jobs.integration.services.postgres.image;
  assert.match(pinned, /@sha256:[0-9a-f]{64}$/);
  assert.equal(onlyJob().services.postgres.image, pinned);
});

test("ci.yml and the check command do not run the catalog comparison", () => {
  assert.doesNotMatch(read(".github/workflows/ci.yml"), /catalog-diff/);
  assert.doesNotMatch(JSON.stringify(STEPS.map(({ name, command }) => [name, command])), /catalog-diff/);
});
