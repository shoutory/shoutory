import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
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
const SCAN = ".github/workflows/image-scan.yml";

test("the weekly jobs read only, hold no secret and try nothing twice", () => {
  for (const source of [text, read(SCAN)]) {
    const { permissions, jobs: found } = parse(source);
    assert.deepEqual(permissions, {});
    for (const [id, job] of Object.entries(found)) {
      const granted = Object.values(job.permissions ?? {});
      assert.ok(granted.length > 0 && granted.every((level) => level === "read"), id);
      assert.ok(job["timeout-minutes"] > 0, id);
    }
    assert.doesNotMatch(source, /secrets\.|continue-on-error|--retry|--retries|nick-fields\/retry/);
  }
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

test("the published image is scanned in a workflow of its own, on both architectures, by the gate's script", () => {
  // Alone, so that another weekly job that fails does not colour the scan's result.
  const alone = parse(read(SCAN));
  assert.deepEqual(Object.keys(alone.jobs), ["image-scan"]);
  assert.ok(!("image-scan" in jobs));
  assert.deepEqual(alone.on.schedule, [{ cron: "19 5 * * 1" }]);
  assert.ok("workflow_dispatch" in alone.on);
  const scan = alone.jobs["image-scan"];
  assert.deepEqual(scan.strategy.matrix.platform, ["linux/amd64", "linux/arm64"]);
  assert.match(runsOf(scan), /node scripts\/image-scan\.mjs "\$IMAGE"/);
  // Every start of this workflow is a reason to scan.
  assert.equal(scan.if, undefined);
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
  assert.ok(checked.includes("image-scan.yml image-scan"));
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

// The clock steps run as a runner runs them, with `date` and `sudo` stood in for, so nothing here sets a clock.
const STAND_INS = `
date() {
  case "$*" in
    "-u +%H") echo "$HOUR" ;;
    "+%s") echo 1000000 ;;
    "-u -d 12 hours ago +%F") echo 2027-03-07 ;;
    *) echo "unexpected date $*" >&2; return 1 ;;
  esac
}
sudo() { echo "$*" >> calls.txt; }
`;

function clockRun(job, { hour, late = "" }) {
  const cwd = mkdtempSync(join(tmpdir(), "repeat-clock-"));
  const step = (name) => job.steps.find((one) => one.name === name).run;
  const run = (name) => {
    const env = { ...process.env, HOUR: hour, LATE: late, RUNNER_TEMP: "." };
    const ran = spawnSync("bash", ["-e", "-c", STAND_INS + step(name)], { cwd, env, encoding: "utf8" });
    assert.equal(ran.status, 0, ran.stderr);
  };
  const lines = (file) =>
    existsSync(join(cwd, file)) ? readFileSync(join(cwd, file), "utf8").trim().split("\n") : [];
  try {
    run("set the clock when the start is late");
    const set = lines("calls.txt");
    run("put the real time back");
    return { set, back: lines("calls.txt").slice(set.length), noted: lines("repeat/clock.txt") };
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

for (const id of ["repeat-integration", "repeat-journeys"]) {
  test(`${id}: a late midnight pass sets its clock, and puts the real time back`, () => {
    for (const given of [{ hour: "00" }, { hour: "23", late: "true" }]) {
      const { set, back, noted } = clockRun(jobs[id], given);
      assert.deepEqual(set, ["timedatectl set-ntp false", "date -u -s 2027-03-07 23:55:00"]);
      assert.deepEqual(noted, ["clock set"]);
      assert.match(back[0], /^date -u -s @10000(0\d|[1-5]\d)$/);
      assert.equal(back[1], "timedatectl set-ntp true");
    }
    assert.deepEqual(clockRun(jobs[id], { hour: "23" }), { set: [], back: [], noted: [] });
  });

  test(`${id}: the clock is set for the midnight pass alone, and restored before the upload`, () => {
    const { steps } = jobs[id];
    const at = (found) => steps.findIndex(found);
    const set = steps[at((one) => one.name === "set the clock when the start is late")];
    assert.equal(set.if, "matrix.pass == 'midnight' && (github.event_name == 'schedule' || inputs.late)");
    assert.equal(set.env.LATE, "${{ inputs.late }}");
    const back = at((one) => one.name === "put the real time back");
    assert.equal(steps[back].if, "${{ always() }}");
    assert.ok(back > at((one) => one.run?.includes("pnpm verify --only")));
    assert.ok(back < at((one) => one.uses?.startsWith("actions/upload-artifact@")));
  });
}

test("a run started by hand can try the late path, and is then asked to cross midnight", () => {
  assert.equal(workflow.on.workflow_dispatch.inputs.late.type, "boolean");
  const compare = jobs["repeat-compare"].steps.find((one) => one.run?.includes("repeat-diff.mjs"));
  assert.equal(compare.env.REPEAT_MIDNIGHT, "${{ github.event_name == 'schedule' || inputs.late }}");
});

test("the mutation run has a floor", () => {
  assert.match(read("stryker.config.mjs"), /thresholds: \{ break: \d+ \}/);
});
