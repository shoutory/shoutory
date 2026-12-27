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
// with HTTP 422, so each is written quoted.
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

// Each suite waits in a group of its own, each run on its own machine, so that runs of different suites wait for nothing
// (a group holds one running and one pending run). The weekly soak keeps a group no run started by hand shares, a soak
// included, so neither takes the other's place.
test("measure.yml queues a second run of a suite instead of cancelling the first, and keeps the schedule in a group of its own", () => {
  const { concurrency } = workflow();
  assert.equal(
    concurrency.group,
    "measure-${{ github.event_name == 'schedule' && 'weekly' || inputs.suite || 'soak' }}",
  );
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
    ["capacity", 325, 115],
    ["pages", 130, 40],
    ["guarantees", 137, 60],
    ["scale", 140, 75],
    ["stress-a", 160, 140],
    ["stress-b", 190, 180],
    ["stress-c", 130, 120],
    ["stress-d", 270, 110],
    ["stress-e", 100, 90],
    ["stress-f", 235, 225],
  ])
    assert.ok(
      limits.includes(`inputs.suite == '${suite}' && (inputs.scale == 'full' && ${full} || ${smoke})`),
      suite,
    );
  // No suite matches a scheduled run, which has no inputs: it takes the soak's limit at the full scale.
  assert.ok(limits.endsWith("|| (inputs.scale == 'smoke' && 60 || 190) }}"));
});

// Each language at each width is a machine of its own, so one cut or failed job leaves the other three their pages.
test("the pages suite runs four jobs, one for each language and width, each with an artifact of its own", () => {
  const job = onlyJob();
  assert.equal(job.strategy["fail-fast"], false);
  assert.equal(
    job.strategy.matrix.shard,
    `\${{ fromJSON(inputs.suite == 'pages' && '["en-390","en-1440","ar-390","ar-1440"]' || '["all"]') }}`,
  );
  const measure = job.steps.find((one) => one.name === "Measure");
  assert.equal(measure.env.PAGES_SHARD, "${{ matrix.shard }}");
  const [upload] = stepsUsing("actions/upload-artifact@");
  for (const name of [job.name, upload.with.name]) assert.match(name, /matrix\.shard != 'all'/);
  assert.ok(workflow().on.workflow_dispatch.inputs.suite.options.includes("pages"));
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

// An image with no slash in its name, such as an official one, is not caught by the scan above.
test("every image a measurement overlay names carries a tag and a digest", () => {
  const images = globSync("perf/measure/compose*.yml", { cwd: root })
    .flatMap((file) => [...read(file).matchAll(/^\s*image:\s*(\S+)/gm)])
    .map((one) => one[1])
    .filter((image) => !image.startsWith("${"));
  assert.ok(images.length > 0, "an overlay names an image");
  for (const image of images) assert.match(image, /^[a-z0-9./_-]+:[\w.-]+@sha256:[0-9a-f]{64}$/);
});

// A stress run counts each copy's answered requests in its log, so no run may reach the size the log is rotated at.
// A daemon refuses a written-out "-1", so the size is a number with a unit. The run on the base stack uses the split
// overlay alone.
test("each API copy a stress run counts keeps its whole log, whatever the daemon's defaults", () => {
  for (const [file, names] of [
    ["perf/measure/compose.measure.yml", ["shoutory"]],
    ["perf/measure/compose.stress.yml", ["shoutory", "shoutory2"]],
  ]) {
    const { services } = parse(read(file), { logLevel: "error" });
    for (const name of names) {
      const { driver, options } = services[name].logging ?? {};
      assert.equal(driver, "json-file", `${file}: ${name}`);
      const [, size, unit] = /^([1-9]\d*)([kmg])$/.exec(options["max-size"]) ?? [];
      assert.ok(size * 1024 ** "kmg".indexOf(unit) >= 1024 ** 2, `${name}: max-size ${options["max-size"]}`);
    }
  }
});

// Compose merges such a service's lists twice, and some versions refuse the file over the repeated items.
test("no overlay service extends another under a name the self-host file already defines", () => {
  // The overlays' `!reset` tags are Compose's own, so the reader's warnings about them are off.
  const services = (file) => Object.entries(parse(read(file), { logLevel: "error" }).services);
  const selfHost = new Set(services("docker/compose.yml").map(([name]) => name));
  const extending = globSync("perf/measure/compose*.yml", { cwd: root })
    .flatMap((file) => services(file))
    .filter(([name, service]) => selfHost.has(name) && service.extends)
    .map(([name]) => name);
  assert.deepEqual(extending, []);
});

test("every image reference in scripts, perf and .github carries a sha256 digest", () => {
  const files = globSync("{scripts,perf,.github}/**/*.{mjs,js,ts,yml,yaml,json}", { cwd: root });
  assert.ok(files.length > 0);
  for (const file of files) assert.deepEqual(unpinned(read(file)), [], file);
});
