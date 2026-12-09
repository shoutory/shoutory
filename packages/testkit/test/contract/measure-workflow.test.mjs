import { strict as assert } from "node:assert";
import { globSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parse, parseDocument } from "yaml";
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

// GitHub reads the workflow as YAML 1.1, where an unquoted on, off, yes, no, true, false, y or n is a boolean, while this
// repository's parser reads them as strings. A choice whose options or default are such a word is refused at dispatch
// with HTTP 422 ("Provided value off for input explain not in the list of allowed values"), so each is written quoted.
test("no choice input has an option or a default that YAML 1.1 reads as a boolean", () => {
  const YAML_11_BOOLEAN = /^(y|n|yes|no|true|false|on|off)$/i;
  const inputs = parseDocument(read(MEASURE)).getIn(["on", "workflow_dispatch", "inputs"]);
  const unquoted = [];
  for (const { key, value: input } of inputs.items) {
    const scalars = [input.get("default", true), ...(input.get("options", true)?.items ?? [])];
    for (const scalar of scalars)
      if (scalar && scalar.type === "PLAIN" && YAML_11_BOOLEAN.test(String(scalar.value)))
        unquoted.push(`${key.value}: ${scalar.value}`);
  }
  assert.deepEqual(unquoted, [], "quote each of these");
});

// A scheduled run has no inputs, so each one the run needs falls back to the soak at the full scale; a dispatched run's own
// input wins. The first scheduled run is the proof that the fallback reads as intended.
test("measure.yml reads every input with a fallback, so a scheduled run is the soak at the full scale", () => {
  const text = read(MEASURE);
  const uses = [...text.matchAll(/inputs\.(scale|suite|recovery_rate|explain)(?! \|\| | == )/g)];
  assert.deepEqual(
    uses.map((one) => one[0]),
    [],
    "an input read without a fallback",
  );
  assert.match(text, /inputs\.suite \|\| 'soak'/);
  assert.match(text, /inputs\.scale \|\| 'full'/);
  assert.match(text, /inputs\.recovery_rate \|\| 30/);
});

// auto_explain adds time to every statement, so it is off unless the dispatch asks for it, and a scheduled run, which has
// no inputs, never has it.
test("the explain input is off by default, reaches the run through the environment, and has a fallback", () => {
  const input = workflow().on.workflow_dispatch.inputs.explain;
  assert.equal(input.type, "choice");
  assert.deepEqual(input.options, ["off", "on"]);
  assert.equal(input.default, "off");
  const measure = onlyJob().steps.find((one) => one.name === "Measure");
  assert.equal(measure.env.EXPLAIN, "${{ inputs.explain || 'off' }}");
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

// A profile is written when the process exits and Node needs a folder the app's user can write, so the workflow makes one
// inside the folder the artifact upload keeps and the measurement's override points both services at it.
test("the measurement override profiles the API and the worker into a folder the artifact keeps", () => {
  const services = parse(read("perf/measure/compose.measure.yml")).services;
  for (const name of ["shoutory", "worker"]) {
    // The flags are on the app's own command, not in NODE_OPTIONS: every node process of the container reads that, the
    // health check's included, and each would write a profile of its own.
    assert.equal(services[name].environment.NODE_OPTIONS, undefined, `${name} sets no NODE_OPTIONS`);
    const options = services[name].entrypoint;
    assert.ok(Array.isArray(options), `${name} starts the app with its own entrypoint`);
    assert.equal(options[0], "/nodejs/bin/node", `${name} runs the image's node`);
    assert.ok(options.at(-1).endsWith("/apps/api/dist/main.js"), `${name} still runs the app's main file`);
    assert.ok(options.includes("--import"), `${name} keeps the telemetry preload of the image`);
    assert.ok(options.includes("--cpu-prof"), `${name} starts the profiler`);
    assert.ok(options.includes("--cpu-prof-dir=/profiles"), `${name} writes to /profiles`);
    assert.ok(
      options.some((one) => /^--cpu-prof-interval=\d+$/.test(one)),
      `${name} sets the sampling interval, so a long run stays under the artifact file cap`,
    );
    assert.ok(
      services[name].volumes.includes("../.artifacts/measure/profiles:/profiles"),
      `${name} mounts it`,
    );
    assert.equal(
      services[name].stop_grace_period,
      "30s",
      `${name} gets time to exit, since the profile is written then`,
    );
  }
  const steps = onlyJob().steps;
  const uploaded = steps.filter((one) => String(one.uses ?? "").startsWith("actions/upload-artifact@"));
  assert.ok(
    uploaded.some((one) => ".artifacts/measure/profiles".startsWith(`${one.with.path}/`)),
    "the profile folder is inside the uploaded path",
  );
  const prepare = steps.findIndex((one) =>
    /mkdir -p -m 777 \.artifacts\/measure\/profiles/.test(one.run ?? ""),
  );
  assert.ok(prepare >= 0, "a step makes the folder world-writable");
  const measure = steps.findIndex((one) => one.name === "Measure");
  assert.ok(prepare < measure, "and runs before the measurement");
});

// The profile files are made by the container's own user, readable by it alone; an upload that cannot read one fails whole
// and loses every file of the run, so the files are opened to the runner after the stack has stopped and before the upload.
test("the profile files are made readable to the runner on every run, before the artifact upload", () => {
  const steps = onlyJob().steps;
  const open = steps.findIndex((one) =>
    /sudo chmod -R a\+rX \.artifacts\/measure\/profiles/.test(one.run ?? ""),
  );
  assert.ok(open >= 0, "a step opens the profile files with sudo");
  assert.match(String(steps[open].if), /always\(\)/);
  const upload = steps.findIndex((one) => String(one.uses ?? "").startsWith("actions/upload-artifact@"));
  assert.ok(open < upload, "and runs before the upload");
  const sizeCap = steps.findIndex((one) => /-size \+40M/.test(one.run ?? ""));
  assert.ok(open <= sizeCap, "and no later than the size cap, which reads the files");
});

test("the check command and the workflow both have the size-budget step", () => {
  assert.ok(STEPS.some((step) => step.name === "size-budget"));
  assert.ok(Object.hasOwn(parse(read(".github/workflows/ci.yml")).jobs, "size-budget"));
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
