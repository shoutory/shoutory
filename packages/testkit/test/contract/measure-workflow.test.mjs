import { strict as assert } from "node:assert";
import { globSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { STEPS } from "../../../../scripts/verify.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const read = (file) => readFileSync(join(root, file), "utf8");
const MEASURE = ".github/workflows/measure.yml";
const workflow = () => parse(read(MEASURE));
const onlyJob = () => {
  const jobs = Object.values(workflow().jobs);
  assert.equal(jobs.length, 1, "measure.yml has one job");
  return jobs[0];
};
const stepsUsing = (action) => onlyJob().steps.filter((step) => String(step.uses ?? "").startsWith(action));

// The measurement is started by hand on a ref the owners choose or by the weekly soak, never by an event an outsider can raise.
test("measure.yml starts only by workflow_dispatch with a scale input of smoke or full, and by one weekly schedule", () => {
  const { on } = workflow();
  assert.deepEqual(Object.keys(on).sort(), ["schedule", "workflow_dispatch"]);
  assert.equal(on.schedule.length, 1);
  assert.match(on.schedule[0].cron, /^\d+ \d+ \* \* \d$/, "one run a week");
  const scale = on.workflow_dispatch.inputs.scale;
  assert.equal(scale.type, "choice");
  assert.deepEqual(scale.options, ["smoke", "full"]);
});

// A scheduled run has no inputs, so each one the run needs falls back to the soak at the full scale; a dispatched run's own
// input wins. The first scheduled run is the proof that the fallback reads as intended.
test("measure.yml reads every input with a fallback, so a scheduled run is the soak at the full scale", () => {
  const text = read(MEASURE);
  const uses = [...text.matchAll(/inputs\.(scale|suite|recovery_rate)(?! \|\| | == )/g)];
  assert.deepEqual(
    uses.map((one) => one[0]),
    [],
    "an input read without a fallback",
  );
  assert.match(text, /inputs\.suite \|\| 'soak'/);
  assert.match(text, /inputs\.scale \|\| 'full'/);
  assert.match(text, /inputs\.recovery_rate \|\| 30/);
});

test("the recovery rate default is one number in the run script, the input default and the fallback", () => {
  const inScript = Number(/const DEFAULT_RECOVERY_RATE = (\d+);/.exec(read("perf/measure/run.mjs"))?.[1]);
  const inInput = workflow().on.workflow_dispatch.inputs.recovery_rate.default;
  const inFallback = Number(/inputs\.recovery_rate \|\| (\d+)/.exec(read(MEASURE))?.[1]);
  assert.deepEqual([inInput, inFallback], [inScript, inScript]);
});

test("measure.yml grants no permission at the top and contents read to its one job", () => {
  assert.deepEqual(workflow().permissions, {});
  assert.deepEqual(onlyJob().permissions, { contents: "read" });
});

test("measure.yml names no secret and no environment", () => {
  assert.doesNotMatch(read(MEASURE), /secrets\./);
  assert.equal(onlyJob().environment, undefined);
  assert.equal(workflow().environment, undefined);
});

// The weekly soak waits in its own group, so a dispatched smoke is never queued behind it, and a scheduled run never takes
// the place of a dispatched full measurement (a group holds one running and one pending run).
test("measure.yml queues a second run instead of cancelling the first, and keeps the schedule in a group of its own", () => {
  const { concurrency } = workflow();
  assert.equal(concurrency.group, "measure-${{ github.event_name == 'schedule' && 'soak' || 'dispatch' }}");
  assert.equal(concurrency["cancel-in-progress"], false);
});

test("measure.yml runs on ubuntu-24.04 for at most six hours with the k6 usage report off", () => {
  const job = onlyJob();
  assert.equal(job["runs-on"], "ubuntu-24.04");
  assert.equal(job["timeout-minutes"], 360);
  const env = { ...workflow().env, ...job.env };
  assert.equal(String(env.K6_NO_USAGE_REPORT), "true");
});

test("the measure step is cut after the minutes of its suite and scale", () => {
  const step = onlyJob().steps.find((one) => one.name === "Measure");
  const limits = String(step["timeout-minutes"]);
  for (const [suite, full, smoke] of [
    ["capacity", 345, 120],
    ["guarantees", 130, 60],
    ["scale", 140, 75],
  ])
    assert.ok(
      limits.includes(`inputs.suite == '${suite}' && (inputs.scale == 'full' && ${full} || ${smoke})`),
      suite,
    );
  // No suite matches a scheduled run, which has no inputs: it takes the soak's limit at the full scale.
  assert.ok(limits.endsWith("|| (inputs.scale == 'smoke' && 60 || 190) }}"));
});

test("every checkout of measure.yml keeps no credentials", () => {
  const checkouts = stepsUsing("actions/checkout@");
  assert.ok(checkouts.length > 0);
  for (const step of checkouts) assert.equal(step.with["persist-credentials"], false);
});

test("every artifact upload of measure.yml runs always and has a retention period", () => {
  const uploads = stepsUsing("actions/upload-artifact@");
  assert.ok(uploads.length > 0);
  for (const step of uploads) {
    assert.match(String(step.if), /always\(\)/);
    assert.ok(Number.isInteger(step.with["retention-days"]), "retention-days");
  }
});

test("the check command and the workflow both have the size-budget step", () => {
  assert.ok(STEPS.some((step) => step.name === "size-budget"));
  const jobs = Object.values(parse(read(".github/workflows/ci.yml")).jobs);
  const runs = jobs.flatMap((job) => job.steps ?? []).map((step) => step.run);
  assert.ok(runs.includes("pnpm verify --only size-budget"));
});

const IMAGE_LINE = /\bdocker\b|^\s*-?\s*image:|"image"/;
const IMAGE_TOKEN =
  /(?<![\w/.:-])(?:[a-z0-9.-]+(?::\d+)?\/)?[a-z0-9._-]+\/[a-z0-9._/-]+:[\w.-]+(?:@sha256:[0-9a-f]{64})?/g;
const unpinned = (text) =>
  text
    .split(/\r?\n/)
    .filter((line) => IMAGE_LINE.test(line) && !/https?:\/\//.test(line))
    .flatMap((line) => line.match(IMAGE_TOKEN) ?? [])
    .filter((reference) => !reference.includes("@sha256:"));

test("the image scan flags a reference with no digest and passes one with a digest", () => {
  const digest = `@sha256:${"a".repeat(64)}`;
  assert.deepEqual(unpinned("docker pull grafana/k6:2.4.0"), ["grafana/k6:2.4.0"]);
  assert.deepEqual(unpinned(`docker pull grafana/k6:2.4.0${digest}`), []);
  assert.deepEqual(unpinned("    image: postgres:18.6-alpine"), []);
  assert.deepEqual(unpinned("    image: library/postgres:18.6-alpine"), ["library/postgres:18.6-alpine"]);
});

test("every image reference in scripts, perf and .github carries a sha256 digest", () => {
  const files = globSync("{scripts,perf,.github}/**/*.{mjs,js,ts,yml,yaml,json}", { cwd: root });
  assert.ok(files.length > 0);
  for (const file of files) assert.deepEqual(unpinned(read(file)), [], file);
});
