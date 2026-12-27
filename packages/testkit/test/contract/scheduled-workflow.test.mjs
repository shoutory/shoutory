import { strict as assert } from "node:assert";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, posix, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { APP_HOST } from "../../../../e2e/fixtures/simulators-plan.ts";
import { PASSES, SUITES } from "../../../../scripts/repeat-diff.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const read = (path) => readFileSync(join(root, path), "utf8");
const text = read(".github/workflows/scheduled.yml");
const workflow = parse(text);
const { jobs } = workflow;
const WEEKLY = "37 22 * * 0";
const runsOf = (job) => job.steps.map((step) => step.run ?? "").join("\n");

test("the weekly jobs read only, hold no secret and try nothing twice", () => {
  for (const [id, job] of Object.entries(jobs)) {
    const granted = Object.values(job.permissions ?? {});
    assert.ok(granted.length > 0 && granted.every((level) => level === "read"), id);
    assert.ok(job["timeout-minutes"] > 0, id);
  }
  assert.doesNotMatch(text, /secrets\.|continue-on-error|--retry|--retries|nick-fields\/retry/);
});

test("Firefox and WebKit run both journey shards from the image of the pinned Playwright, by digest", () => {
  const { browsers } = jobs;
  assert.deepEqual(browsers.strategy.matrix, {
    browser: ["firefox", "webkit"],
    shard: ["journeys-a", "journeys-b"],
  });
  const pinned = JSON.parse(read("package.json")).devDependencies["@playwright/test"];
  assert.match(
    runsOf(browsers),
    new RegExp(`mcr\\.microsoft\\.com/playwright:v${pinned}-noble@sha256:[0-9a-f]{64}`),
  );
  const run = browsers.steps.find((step) => step.run === "pnpm verify --only e2e");
  assert.equal(run.env.SHOUTORY_E2E_BROWSER, "${{ matrix.browser }}");
  assert.equal(run.env.SHOUTORY_E2E_SHARD, "${{ matrix.shard }}");
  assert.match(run.env.SHOUTORY_E2E_BROWSER_WS, /^ws:\/\/127\.0\.0\.1:/);
  // The browser and the runner's calls reach the app around the test proxy, so their container must know its name.
  assert.ok(
    runsOf(browsers).includes(`--add-host ${APP_HOST}:127.0.0.1 `),
    "the app's name in the container",
  );
});

test("the published image is scanned on both architectures by the script the gate uses", () => {
  const scan = jobs["image-scan"];
  assert.deepEqual(scan.strategy.matrix.platform, ["linux/amd64", "linux/arm64"]);
  assert.match(runsOf(scan), /node scripts\/image-scan\.mjs "\$IMAGE"/);
  assert.match(read("scripts/image-smoke.mjs"), /from "\.\/image-scan\.mjs"/);
});

// `verify.mjs` reads an installed package as it loads, so whatever imports it cannot start in a bare checkout.
const needsVerify = (file) =>
  file === "scripts/verify.mjs" ||
  [...read(file).matchAll(/^(?:import|export)[^;]*?from "(\.[^"]+)";/gm)].some(([, path]) =>
    needsVerify(posix.join(posix.dirname(file), path)),
  );

test("a job that runs a script which imports verify.mjs installs first, before any login", () => {
  const files = readdirSync(join(root, ".github/workflows"));
  const checked = [];
  for (const file of files) {
    for (const [id, job] of Object.entries(parse(read(`.github/workflows/${file}`)).jobs)) {
      const steps = job.steps ?? [];
      const at = steps.findIndex((step) =>
        [...(step.run ?? "").matchAll(/\bnode ([\w./-]+\.mjs)/g)].some(([, path]) => needsVerify(path)),
      );
      if (at < 0) continue;
      checked.push(`${file} ${id}`);
      const install = steps.findIndex((step) => step.run?.startsWith("pnpm install --frozen-lockfile"));
      const login = steps.findIndex((step) => step.uses?.startsWith("docker/login-action@"));
      assert.ok(install >= 0 && install < at, `${file} ${id} installs before the script`);
      assert.ok(login < 0 || install < login, `${file} ${id} installs before the login`);
    }
  }
  assert.ok(checked.includes("scheduled.yml image-scan"));
});

test("every pass of the repeat run is compared, one of them across midnight", () => {
  const integration = jobs["repeat-integration"];
  const journeys = jobs["repeat-journeys"];
  assert.deepEqual(integration.strategy.matrix.pass, PASSES);
  assert.deepEqual(journeys.strategy.matrix.pass, PASSES);
  assert.deepEqual(["integration", ...journeys.strategy.matrix.shard], SUITES);
  assert.ok(workflow.on.schedule.some(({ cron }) => cron === WEEKLY));
  for (const job of [integration, journeys]) {
    assert.match(job.if, new RegExp(WEEKLY.replaceAll("*", "\\*")));
    const wait = job.steps.find((step) => step.if?.includes("matrix.pass == 'midnight'"));
    assert.match(wait.run, /date -u \+%H/);
    // A cron often starts late: both hours before midnight wait, and the job's time covers the wait and the tests.
    assert.match(wait.run, /= 22 \][\s\S]*= 23 \]/);
    assert.equal(job["timeout-minutes"], 150);
  }
  const compare = jobs["repeat-compare"];
  assert.deepEqual(compare.needs, ["repeat-integration", "repeat-journeys"]);
  assert.match(compare.if, /!cancelled\(\)/);
  assert.match(runsOf(compare), /node scripts\/repeat-diff\.mjs/);
});

test("the mutation run has a floor", () => {
  assert.match(read("stryker.config.mjs"), /thresholds: \{ break: \d+ \}/);
});
