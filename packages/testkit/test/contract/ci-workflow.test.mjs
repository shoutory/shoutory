import { strict as assert } from "node:assert";
import { globSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { JOINED } from "../../../../scripts/ci-aggregate.mjs";
import { IMAGES, STEPS } from "../../../../scripts/verify.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const dir = join(root, ".github/workflows");
const files = () => readdirSync(dir).filter((file) => /\.ya?ml$/.test(file));
const read = (file) => readFileSync(join(dir, file), "utf8");
const EARLY = "early run, not the gate";
const checkCommand = /^pnpm verify --only (\S+)$/;
const checkSteps = (job) => (job.steps ?? []).filter((step) => checkCommand.test(step.run ?? ""));
const { ci: aggregate, ...jobs } = parse(read("ci.yml")).jobs;

test("every uses: line is pinned to a 40-character commit SHA with a version comment", () => {
  const actions = globSync(".github/actions/**/action.{yml,yaml}", { cwd: root });
  const lines = [
    ...files().flatMap((file) => read(file).split(/\r?\n/)),
    ...actions.flatMap((file) => readFileSync(join(root, file), "utf8").split(/\r?\n/)),
  ];
  const uses = lines.filter((line) => /^\s*(-\s*)?uses:/.test(line));
  assert.ok(uses.length > 0, "no uses: line scanned");
  const loose = uses.filter((line) => !/uses:\s*(\.\/\S+|\S+@[0-9a-f]{40}\s+# v\d\S*)\s*$/.test(line));
  assert.deepEqual(loose, []);
});

test("no workflow uses pull_request_target or workflow_run", () => {
  assert.ok(files().length > 0);
  for (const file of files()) {
    assert.doesNotMatch(JSON.stringify(parse(read(file)).on), /pull_request_target|workflow_run/, file);
  }
});

test("the ci aggregate job runs always and needs every other job", () => {
  assert.ok(Object.keys(jobs).length > 0);
  assert.equal(aggregate.if, "always()");
  assert.deepEqual([...aggregate.needs].sort(), Object.keys(jobs).sort());
});

test("the required status `ci` is the aggregate's name except in a run that takes new pictures", () => {
  assert.equal(
    aggregate.name,
    `\${{ inputs.early-run && '${EARLY}' || inputs.update-visual-snapshots && 'ci (pictures)' || 'ci' }}`,
  );
  const step = jobs.tests.steps.find((one) => one.id === "testkit-contract");
  // Neither run is the gate, so a screen may have no picture yet in both.
  assert.equal(
    step.env?.SHOUTORY_VISUAL_PICTURES_PENDING,
    "${{ inputs.update-visual-snapshots || inputs.early-run }}",
  );
});

test("an early run is asked for by hand, leaves out only the browser jobs and names itself", () => {
  const ci = parse(read("ci.yml"));
  const input = ci.on.workflow_dispatch.inputs["early-run"];
  assert.deepEqual([input?.type, input?.default], ["boolean", false]);
  // Empty keeps the run's usual title.
  assert.equal(ci["run-name"], `\${{ inputs.early-run && '${EARLY}' || '' }}`);
  // A full run of the same branch never waits behind an early one.
  assert.match(ci.concurrency.group, /inputs\.early-run/);
  // The tests job reads it only for the screen pictures: without that one value it must not mention it at all.
  const rest = structuredClone(jobs);
  delete rest.tests.steps.find((one) => one.id === "testkit-contract").env.SHOUTORY_VISUAL_PICTURES_PENDING;
  const conditional = Object.entries(rest).filter(([, job]) => JSON.stringify(job).includes("early-run"));
  assert.deepEqual(
    conditional.map(([id]) => id),
    ["e2e"],
  );
  assert.equal(jobs.e2e.if, "${{ !inputs.early-run }}");
  const judged = aggregate.steps.find((step) => step.run === "node scripts/ci-aggregate.mjs");
  assert.equal(judged.env.EARLY_RUN, "${{ inputs.early-run }}");
});

const ran = () =>
  Object.entries(jobs).flatMap(([id, job]) =>
    checkSteps(job).map((step) => ({ id, job, step, name: step.run.match(checkCommand)[1] })),
  );
const jobOf = (name) => ran().find((one) => one.name === name);
const GUARD = "${{ !cancelled() && steps.install.outcome == 'success' }}";
// What a check needs made or fetched first, in the same job: the built registry, the web build, its scanner's image.
const PREPARATIONS = {
  "capability-matrix": { id: "build-registry", run: "pnpm exec tsc -b" },
  "size-budget": { id: "web-build", run: "pnpm --filter @shoutory/web run build" },
  ...Object.fromEntries(
    STEPS.filter((step) => IMAGES[step.name]).map((step) => [
      step.name,
      { id: `pull-${step.name}`, run: `docker pull ${IMAGES[step.name]}` },
    ]),
  ),
};
const guardAfter = (id) => GUARD.replace(" }}", ` && steps.${id}.outcome == 'success' }}`);

// The public repository is on the free plan: 20 jobs at once
// (https://docs.github.com/en/actions/reference/limits, read 2026-12-24). A job past that waits for whichever ends
// first, which may be a long one, so the jobs that wait are chosen here.
const JOBS_AT_ONCE = 20;
const copies = (job) => Object.values(job.strategy?.matrix ?? {}).reduce((n, list) => n * list.length, 1);

test("no more jobs start at once than the plan runs, and a job that waits runs whatever the other one found", () => {
  const atStart = Object.values(jobs).filter((job) => !job.needs);
  const total = atStart.reduce((sum, job) => sum + copies(job), 0);
  assert.ok(total <= JOBS_AT_ONCE, `${total} jobs start at once`);
  for (const [id, job] of Object.entries(jobs).filter(([, one]) => one.needs)) {
    assert.equal(job.if, "${{ !cancelled() }}", id);
  }
});

test("every check is run by exactly one job and every job runs checks", () => {
  assert.deepEqual(
    ran()
      .map((one) => one.name)
      .sort(),
    STEPS.map((step) => step.name).sort(),
  );
  for (const [id, job] of Object.entries(jobs)) assert.ok(checkSteps(job).length > 0, `${id} runs no check`);
});

test("a job of one check is named after it; a joined job runs each check though an earlier one failed", () => {
  for (const [id, job] of Object.entries(jobs)) {
    const checks = checkSteps(job);
    if (!JOINED.includes(id)) {
      assert.equal(checks.length, 1, `${id} must run one check-command step`);
      assert.equal(checks[0].run.match(checkCommand)[1], id, `${id} must run the step of its own name`);
      continue;
    }
    assert.equal(job.outputs?.checks, "${{ toJSON(steps) }}", `${id}: the step results are not handed on`);
    assert.ok(
      job.steps.some((step) => step.id === "install" && /^pnpm install --frozen-lockfile$/.test(step.run)),
    );
    assert.equal(job["continue-on-error"], undefined, id);
    const expected = ["install"];
    for (const step of checks) {
      const name = step.run.match(checkCommand)[1];
      assert.equal(step.id, name, `${id}: the step id names the check`);
      assert.equal(step["continue-on-error"], undefined, `${id}/${name}`);
      const preparation = PREPARATIONS[name];
      if (preparation) expected.push(preparation.id);
      expected.push(name);
      // It runs after an earlier check failed, but not without what it reads, which would be another check's leftover.
      const condition = preparation ? guardAfter(preparation.id) : GUARD;
      assert.equal(step.if, condition, `${id}/${name}: condition`);
    }
    // Every step that can turn red carries an id, so the aggregate names it.
    const named = job.steps.flatMap((step) => (step.id ? [step.id] : []));
    assert.deepEqual(named.toSorted(), expected.toSorted(), `${id}: step ids`);
    assert.ok(
      job.steps.every((step) => step.id || !step.run),
      `${id}: a step runs under no name`,
    );
    for (const name of expected.filter((one) => one !== "install" && !STEPS.some((s) => s.name === one))) {
      const at = job.steps.findIndex((step) => step.id === name);
      const { run, if: condition } = job.steps[at];
      const check = Object.keys(PREPARATIONS).find((one) => PREPARATIONS[one].id === name);
      assert.equal(run, PREPARATIONS[check].run, `${id}/${name}`);
      assert.equal(condition, GUARD, `${id}/${name}: it stops after an earlier failure`);
      assert.equal(job.steps[at]["continue-on-error"], undefined, `${id}/${name}`);
      assert.equal(job.steps[at + 1].id, check, `${id}: ${name} does not come just before its check`);
    }
  }
  const withResults = Object.keys(jobs).filter((id) => jobs[id].outputs?.checks !== undefined);
  assert.deepEqual(withResults.sort(), [...JOINED].sort(), "the aggregate and the workflow disagree");
});

test("every image of the check command's table carries a digest and is used by a job of ci.yml or measure.yml", () => {
  const text = `${read("ci.yml")}\n${read("measure.yml")}`;
  for (const [name, reference] of Object.entries(IMAGES)) {
    assert.match(reference, /@sha256:[0-9a-f]{64}$/, name);
    assert.ok(text.includes(reference), `${name}: reference missing from both workflows`);
  }
});

test("each scanner image is pulled just before its check, in the same job", () => {
  for (const [name, reference] of Object.entries(IMAGES)) {
    const check = STEPS.find((one) => one.name === name);
    if (!check) continue;
    const { job, step } = jobOf(name);
    assert.equal(job.steps[job.steps.indexOf(step) - 1].run, `docker pull ${reference}`, name);
    assert.ok(check.command.includes(reference), name);
  }
});

test("the lockfile check compares a pull request with its base branch and beta with its parent", () => {
  // Empty leaves the script to compare with where the commit left main.
  assert.equal(
    jobOf("supply-chain").step.env?.SUPPLY_CHAIN_BASE,
    "${{ github.event_name == 'pull_request' && 'HEAD^1' || github.ref == 'refs/heads/beta' && 'HEAD~1' || '' }}",
  );
});

test("a check that reads a build has it made first, and contract tests run before the whole build", () => {
  const runs = (id) => jobs[id].steps.map((step) => step.run ?? "");
  const before = (id, first, then) =>
    assert.ok(
      runs(id).indexOf(first) >= 0 && runs(id).indexOf(first) < runs(id).indexOf(then),
      `${id}: ${first}`,
    );
  // Lint and knip read the checkout before anything is built into it.
  before("static", "pnpm verify --only lint", "pnpm verify --only typecheck");
  before("static", "pnpm verify --only knip", "pnpm verify --only typecheck");
  before("static", "pnpm exec tsc -b", "pnpm verify --only capability-matrix");
  before("tests", "pnpm --filter @shoutory/web run build", "pnpm verify --only size-budget");
  before("tests", "pnpm verify --only contract", "pnpm verify --only build");
  before("tests", "pnpm verify --only testkit-contract", "pnpm verify --only build");
  const gitleaks = jobOf("gitleaks").step;
  assert.match(gitleaks.env.GITLEAKS_LOG_OPTS, /github\.event\.pull_request\.base\.sha/);
  assert.equal(jobOf("commit-message").step.env.PR_TITLE, "${{ github.event.pull_request.title }}");
  const checkout = jobs.security.steps.find((step) => (step.uses ?? "").startsWith("actions/checkout@"));
  assert.equal(checkout.with["fetch-depth"], 0, "the history scan and the lockfile check read the history");
});

test("zizmor reads every workflow and composite action; actionlint, which rejects action files, the workflows", () => {
  const globs = (name) => STEPS.find((step) => step.name === name).globs;
  assert.deepEqual(globs("actionlint"), [".github/workflows/*.{yml,yaml}"]);
  assert.deepEqual(globs("zizmor"), [
    ".github/workflows/*.{yml,yaml}",
    ".github/actions/**/action.{yml,yaml}",
  ]);
});

test("the gitleaks step scans the history of the checked-out branch, not every ref", () => {
  const { command } = STEPS.find((step) => step.name === "gitleaks");
  assert.ok(command.includes(`--log-opts=${process.env.GITLEAKS_LOG_OPTS || "HEAD"}`));
});

test("placeholder steps run a named package script and image-smoke and upgrade scan different files", () => {
  const find = (name) => STEPS.find((step) => step.name === name);
  for (const name of ["build", "e2e", "image-smoke", "upgrade"]) {
    assert.deepEqual(find(name).command.slice(-2), ["run", name], `${name} must run its own script`);
  }
  assert.notDeepEqual(find("upgrade").globs, find("image-smoke").globs);
});

test("a placeholder step scans only the files that make it live, so earlier files never break it", () => {
  const globs = (name) => STEPS.find((step) => step.name === name).globs;
  assert.deepEqual(globs("image-smoke"), ["docker/Dockerfile*"]);
  assert.deepEqual(globs("build"), ["apps/api/src/main.ts"]);
});

test("the integration job runs the role script twice, probes the database on the loopback address and keeps the admin URL out of the job env", () => {
  const job = jobs.integration;
  const roleSteps = job.steps.filter((step) => (step.run ?? "").includes("docker/postgres/init.sql"));
  assert.ok(roleSteps.length >= 2, "the role script must run twice to prove it is idempotent");
  assert.match(job.services.postgres.options, /pg_isready -h 127\.0\.0\.1/);
  assert.equal(job.env.SHOUTORY_TEST_ADMIN_URL, undefined);
  const verify = job.steps.find((step) => checkCommand.test(step.run ?? ""));
  assert.ok(verify.env.SHOUTORY_TEST_ADMIN_URL, "only the step that runs the tests holds the admin URL");
});

test("the integration job starts the S3 simulator by digest, waits for it and gives only the test step its address", () => {
  const job = jobs.integration;
  const start = job.steps.findIndex((step) =>
    /docker run .*versity\/versitygw:v[\d.]+@sha256:[0-9a-f]{64}/s.test(step.run ?? ""),
  );
  assert.ok(start >= 0, "a step must start the pinned S3 gateway image");
  assert.ok(job.steps[start].run.includes("--tmpfs /data") && job.steps[start].run.includes("posix /data"));
  assert.match(
    job.steps[start + 1].run,
    /curl .*http_code.*127\.0\.0\.1:7070/s,
    "the next step must wait for it",
  );
  const verify = job.steps.findIndex((step) => checkCommand.test(step.run ?? ""));
  assert.ok(start + 1 < verify, "the simulator must be ready before the tests run");
  assert.equal(job.steps[verify].env.SHOUTORY_TEST_S3_URL, "http://127.0.0.1:7070");
  assert.equal(job.env.SHOUTORY_TEST_S3_URL, undefined);
});

test("integration runs in matrix jobs 1..N that pass their shard to the check command", () => {
  const job = jobs.integration;
  const shards = job.strategy.matrix.shard;
  assert.ok(shards.length > 1);
  assert.deepEqual(
    shards,
    shards.map((_, at) => at + 1),
  );
  assert.equal(job.strategy["fail-fast"], false, "the shards finish on their own");
  const verify = job.steps.find((step) => checkCommand.test(step.run ?? ""));
  assert.equal(verify.env.SHOUTORY_INTEGRATION_SHARD, `\${{ matrix.shard }}/${shards.length}`);
});

test("a screenshot update run rewrites only the pictures that no longer match", () => {
  const config = readFileSync(join(root, "e2e/playwright.config.ts"), "utf8");
  assert.match(config, /SHOUTORY_E2E_UPDATE_VISUAL === "true" \? "changed" : "missing"/);
});

test("the screenshot update input reaches Playwright only through env, and the artifact holds screenshots only", () => {
  const ci = parse(read("ci.yml"));
  assert.equal(ci.on.workflow_dispatch.inputs["update-visual-snapshots"].type, "boolean");
  const job = jobs.e2e;
  for (const step of job.steps) {
    assert.doesNotMatch(step.run ?? "", /\$\{\{/, "an expression inside a run string");
  }
  const verify = job.steps.find((step) => step.run === "pnpm verify --only e2e");
  assert.match(verify.env.SHOUTORY_E2E_UPDATE_VISUAL, /inputs\.update-visual-snapshots/);
  const upload = job.steps.find((step) => (step.uses ?? "").startsWith("actions/upload-artifact@"));
  assert.match(upload.with.path, /\.png$/, "the artifact holds more than screenshots");
  // Only a run asked to update, and only when the e2e step passed: pictures of a failed run are never uploaded.
  assert.match(upload.if, /inputs\.update-visual-snapshots/, "the upload is not gated by the input");
  assert.match(upload.if, /success\(\)/, "the upload does not wait for the e2e step to pass");
  assert.doesNotMatch(upload.if, /cancelled|always|failure/, "the upload runs after a failed run");
  assert.deepEqual(job.permissions, { contents: "read" });
});

test("a failed e2e step uploads the test results with the pinned upload action, per shard and for a few days only", () => {
  const job = jobs.e2e;
  const uploads = job.steps.filter((step) => (step.uses ?? "").startsWith("actions/upload-artifact@"));
  const failed = uploads.find((step) => /failure\(\)/.test(step.if ?? ""));
  assert.ok(failed, "no upload runs after a failed e2e step");
  assert.equal(failed.uses, uploads[0].uses, "the failure upload uses another pin than the baselines upload");
  assert.equal(failed.with.path, "test-results");
  assert.match(failed.with.name, /matrix\.shard/, "the shards would overwrite each other's results");
  assert.ok(failed.with["retention-days"] <= 7, "the results are kept too long");
  assert.equal(failed.with["if-no-files-found"], "ignore");
  assert.deepEqual(job.permissions, { contents: "read" });
});

test("the e2e matrix lists exactly the shard names of the config, ci needs e2e and no run string holds an expression", () => {
  const table = JSON.parse(readFileSync(join(root, "e2e/shards.json"), "utf8"));
  const job = jobs.e2e;
  assert.deepEqual([...job.strategy.matrix.shard].sort(), Object.keys(table).sort());
  assert.equal(job.strategy["fail-fast"], false, "the shards finish on their own");
  assert.ok(aggregate.needs.includes("e2e"));
  for (const step of job.steps)
    assert.doesNotMatch(step.run ?? "", /\$\{\{/, "an expression inside a run string");
  const verify = job.steps.find((step) => step.run === "pnpm verify --only e2e");
  assert.equal(verify.env.SHOUTORY_E2E_SHARD, "${{ matrix.shard }}");
  const upload = job.steps.find((step) => (step.uses ?? "").startsWith("actions/upload-artifact@"));
  assert.match(upload.with.name, /matrix\.shard/, "the shards would overwrite each other's baselines");
});

test("the browser jobs check every cached system package before the install may use it", () => {
  const { steps } = jobs.e2e;
  const at = (find) => steps.findIndex(find);
  const restore = at((step) => (step.uses ?? "").startsWith("actions/cache/restore@"));
  const seed = at((step) => (step.run ?? "").startsWith("node scripts/apt-debs.mjs seed "));
  const install = at((step) => step.run === "pnpm exec playwright install --with-deps chromium");
  const keep = at((step) => (step.run ?? "").startsWith("node scripts/apt-debs.mjs save "));
  const save = at((step) => (step.uses ?? "").startsWith("actions/cache/save@"));
  assert.ok(restore >= 0 && restore < seed && seed < install, "restore, check, install");
  assert.ok(install < keep && keep < save, "install, keep, save");
  // apt takes an archived file on its size alone, so nothing may be restored straight into its folder.
  assert.doesNotMatch(steps[restore].with.path, /apt\/archives/);
  assert.ok(steps[restore].with.key.startsWith(steps[restore].with["restore-keys"]));
  assert.deepEqual(
    [steps[save].with.path, steps[save].with.key],
    [steps[restore].with.path, steps[restore].with.key],
  );
});

// The clauses a cache step's condition may be made of; any other clause fails the row that meets it.
const CLAUSES = {
  "!startsWith(github.ref, 'refs/tags/')": (run) => !run.ref.startsWith("refs/tags/"),
  "github.event_name != 'pull_request'": (run) => run.event !== "pull_request",
  "steps.debs-cache.outputs.cache-hit != 'true'": () => true,
};
const runsIn = (step, run) =>
  (step.if ?? "")
    .replace(/^\$\{\{ | \}\}$/g, "")
    .split(" && ")
    .every((clause) => {
      assert.ok(CLAUSES[clause], `a clause nothing here reads: ${clause || "(no condition)"}`);
      return CLAUSES[clause](run);
    });

// A workflow run from a pull request may write no cache; a release is published from a tagged commit's green run.
for (const [title, run, restores, saves] of [
  ["a pull request run saves no cache", { event: "pull_request", ref: "refs/pull/1/merge" }, true, false],
  ["a tag run neither saves nor restores a cache", { event: "push", ref: "refs/tags/v1.0.0" }, false, false],
  ["a run on main restores and saves", { event: "push", ref: "refs/heads/main" }, true, true],
]) {
  test(`the package cache: ${title}`, () => {
    const found = (part) =>
      jobs.e2e.steps.find((step) => (step.uses ?? "").startsWith(`actions/cache/${part}@`));
    assert.ok(found("restore") && found("save"), "no restore and save steps");
    assert.deepEqual([runsIn(found("restore"), run), runsIn(found("save"), run)], [restores, saves]);
    const whole = Object.values(jobs).flatMap((job) => job.steps);
    assert.ok(
      !whole.some((step) => (step.uses ?? "").startsWith("actions/cache@")),
      "a step that always saves",
    );
  });
}

test("the package manager is set up before node and no job restores a package cache", () => {
  for (const [id, job] of Object.entries(jobs)) {
    const uses = job.steps.map((step) => step.uses ?? "");
    const pnpm = uses.findIndex((ref) => ref.startsWith("pnpm/action-setup@"));
    const node = uses.findIndex((ref) => ref.startsWith("actions/setup-node@"));
    assert.ok(pnpm >= 0 && pnpm < node, `${id}: pnpm/action-setup must come before setup-node`);
    assert.equal(job.steps[node].with["package-manager-cache"], false, id);
  }
});
