#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, globSync, readFileSync, rmSync, statSync } from "node:fs";
import { dirname, join, matchesGlob, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { greenFor, namedFiles, runFiles, tapCounts, withReceipts } from "./receipts.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SKIPPED_DIRS = new Set([
  "node_modules",
  "dist",
  ".git",
  ".artifacts",
  ".turbo",
  "coverage",
  "test-results",
]);

function binOf(pkg, name) {
  const dir = join(root, "node_modules", pkg);
  const { bin } = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
  return join(dir, typeof bin === "string" ? bin : bin[name]);
}

const node = (script, ...args) => [process.execPath, script, ...args];
const sources = [
  "{apps,packages}/*/{src,test}/**/*.{ts,tsx}",
  "packages/providers/*/{src,test}/**/*.{ts,tsx}",
];
const workflowFiles = [".github/workflows/*.{yml,yaml}", ".github/actions/**/action.{yml,yaml}"];
const unitTests = [
  "{apps,packages}/*/src/**/*.test.ts",
  "packages/providers/*/src/**/*.test.ts",
  "apps/web/src/**/*.test.tsx",
];
// The JSON report lets a skipped or todo test fail the step.
const vitestReport = (step) => `.artifacts/vitest-${step}.json`;
const vitest = (step, ...projects) => ({
  command: node(
    binOf("vitest", "vitest"),
    "run",
    ...projects.flatMap((project) => ["--project", project]),
    "--reporter=default",
    "--reporter=json",
    `--outputFile.json=${vitestReport(step)}`,
  ),
  skips: { json: vitestReport(step) },
});
const nodeTests = { command: [process.execPath, "--test", "--test-reporter=tap"], skips: "node-test" };

// The workflow pulls the same pinned references, so a local run and a CI run are the same tool.
export const IMAGES = {
  semgrep: "semgrep/semgrep:1.189.0@sha256:2408c330d17e5454690bb878ecbe48161ca20dca131c763128f0dc4b01e27d40",
  gitleaks:
    "ghcr.io/gitleaks/gitleaks:v8.30.1@sha256:c00b6bd0aeb3071cbcb79009cb16a60dd9e0a7c60e2be9ab65d25e6bc8abbb7f",
  actionlint:
    "rhysd/actionlint:1.7.12@sha256:b1934ee5f1c509618f2508e6eb47ee0d3520686341fec936f3b79331f9315667",
  zizmor:
    "ghcr.io/zizmorcore/zizmor:1.33.1@sha256:ecd3ffe6158de1322e05a044ed43749bee12b1dccb7e1a7859bc6ac4b2a1c516",
  "osv-scanner":
    "ghcr.io/google/osv-scanner:v2.7.1@sha256:a70ffffc2bfd33482953e5d6b64c6fcdb30239717a07b0f0d3ab2859ce3e4cde",
  // The load generator of the measurement run (AGPL-3.0): used only as an image, never installed, bundled or shipped.
  k6: "grafana/k6:2.4.0@sha256:d41bb79cd8de5a7ad619b53570e3712633e8bff0937010a5c6c57a4747e7a276",
};

// Git needs the read-only mount trusted to read the history.
const container = (name, args, options = []) => [
  "docker",
  "run",
  "--rm",
  "--mount",
  `type=bind,source=${root},target=/src,readonly`,
  "-w",
  "/src",
  ...options,
  IMAGES[name],
  ...args,
];
const trustMount = [
  "-e",
  "GIT_CONFIG_COUNT=1",
  "-e",
  "GIT_CONFIG_KEY_0=safe.directory",
  "-e",
  "GIT_CONFIG_VALUE_0=/src",
];
const gitleaksRange = [`--log-opts=${process.env.GITLEAKS_LOG_OPTS || "HEAD"}`];

// In a linked worktree `.git` is a file naming a folder outside the checkout, which the container cannot follow, so the
// repository behind it is mounted too and git is told where each part is.
export function linkedGit(dir) {
  const dotGit = join(dir, ".git");
  if (!existsSync(dotGit) || statSync(dotGit).isDirectory()) return [];
  const [, named] = readFileSync(dotGit, "utf8").match(/^gitdir: *(.+?)\s*$/m);
  const own = resolve(dir, named);
  const common = resolve(own, readFileSync(join(own, "commondir"), "utf8").trim());
  const inside = ["/git", ...relative(common, own).split(sep)].filter(Boolean).join("/");
  return [
    ...["--mount", `type=bind,source=${common},target=/git,readonly`],
    ...["-e", `GIT_DIR=${inside}`, "-e", "GIT_COMMON_DIR=/git", "-e", "GIT_WORK_TREE=/src"],
  ];
}
const pnpm = (...args) => {
  const exe = process.env.npm_execpath ?? "pnpm";
  return /\.c?js$/.test(exe) ? [process.execPath, exe, ...args] : [exe, ...args];
};
const gitMessage = () =>
  process.env.PR_TITLE ||
  spawnSync("git", ["log", "-1", "--format=%B"], { cwd: root, encoding: "utf8" }).stdout;

// A change in the api, db, core or provider packages leaves the image and browser steps to the full run on main: they
// take minutes and the unit, integration and contract steps already cover those packages.
const IMAGE_INPUTS = [
  "apps/web/**",
  "docker/**",
  "package.json",
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
  ".nvmrc",
  "tsconfig*.json",
  ".dockerignore",
  "scripts/image-smoke.mjs",
  "scripts/image-smoke-figures.mjs",
  "scripts/image-scan.mjs",
];

export const STEPS = [
  {
    name: "typecheck",
    globs: sources,
    // The root tsconfig.json lists the projects that have sources, so an empty package never fails the build. The
    // browser tests are checked by the script's second command: the image is built without them.
    command: pnpm("run", "typecheck"),
  },
  {
    name: "lint",
    globs: ["**/*.{mjs,js,ts,tsx,css,json,grit}"],
    command: node(binOf("@biomejs/biome", "biome"), "check"),
    appendFiles: true,
  },
  {
    name: "knip",
    globs: ["knip.json", "package.json", "{apps,packages}/*/package.json"],
    command: node(binOf("knip", "knip")),
  },
  {
    name: "messages",
    globs: ["apps/web/src/messages/*.po", "apps/web/src/**/*.{ts,tsx}"],
    command: pnpm("--filter", "@shoutory/web", "run", "messages"),
  },
  { name: "unit", globs: unitTests, ...vitest("unit", "unit", "web") },
  { name: "unit-chatham", globs: unitTests, ...vitest("unit-chatham", "unit-chatham", "web-chatham") },
  {
    name: "integration",
    globs: [
      "{apps,packages}/*/test/integration/**/*.test.ts",
      "packages/providers/*/test/integration/**/*.test.ts",
    ],
    env: [
      "SHOUTORY_TEST_ADMIN_URL",
      "SHOUTORY_TEST_S3_URL",
      ...["OWNER", "APP", "WORKER", "AUTH", "READONLY"].map((role) => `SHOUTORY_DATABASE_URL_${role}`),
    ],
    narrow: true,
    // CI splits the suite over several jobs: `index/count` becomes vitest's `--shard`.
    shardEnv: "SHOUTORY_INTEGRATION_SHARD",
    ...vitest("integration", "integration", "integration-horizon"),
  },
  {
    name: "contract",
    globs: [
      "{apps,packages}/*/test/contract/**/*.test.ts",
      "packages/providers/*/test/contract/**/*.test.ts",
    ],
    ...vitest("contract", "contract"),
  },
  {
    // The corpus of hostile inputs and answers, against the fake providers only, so it needs no network and no key.
    name: "ai-golden",
    globs: ["packages/ai/test/contract/golden-*.test.ts"],
    ...vitest("ai-golden", "contract"),
    appendFiles: true,
  },
  {
    name: "sdk",
    globs: ["apps/api/test/sdk/**/*.test.ts"],
    env: [
      "SHOUTORY_TEST_ADMIN_URL",
      ...["OWNER", "APP", "WORKER", "AUTH", "READONLY"].map((role) => `SHOUTORY_DATABASE_URL_${role}`),
    ],
    ...vitest("sdk", "sdk"),
  },
  {
    name: "testkit-contract",
    globs: ["packages/testkit/test/contract/*.test.mjs", "scripts/*.test.mjs", "perf/measure/*.test.mjs"],
    ...nodeTests,
    appendFiles: true,
  },
  {
    name: "invariants",
    globs: ["packages/testkit/test/invariants/*.test.mjs"],
    ...nodeTests,
    appendFiles: true,
  },
  {
    name: "guard",
    globs: ["scripts/check-no-planning-paths.mjs"],
    command: node("scripts/check-no-planning-paths.mjs"),
  },
  {
    // The typecheck step (or `tsc -b`) builds the registry the generator reads.
    name: "capability-matrix",
    globs: [
      "packages/provider-registry/src/index.ts",
      "packages/providers/*/src/manifest.ts",
      "packages/provider-sdk/src/manifest/manifest.ts",
      "docs/providers/capability-matrix.md",
    ],
    command: node("scripts/gen-capability-matrix.mjs", "--check"),
  },
  // The entry files that make a placeholder step live; other files that arrive earlier must not break it.
  { name: "build", globs: ["apps/api/src/main.ts"], command: pnpm("run", "build") },
  // Reads the web build the `build` step leaves in apps/web/dist; the budgets are the "size-limit" entries of package.json.
  {
    name: "size-budget",
    globs: ["apps/web/src/**/*.{ts,tsx,css}", "apps/web/index.html"],
    command: node(binOf("size-limit", "size-limit")),
  },
  {
    name: "e2e",
    docker: true,
    globs: ["e2e/**/*.spec.ts"],
    watch: [...IMAGE_INPUTS, "e2e/**"],
    command: pnpm("run", "e2e"),
  },
  {
    // A stack of its own, with no mail server, which the browser journeys above all need.
    name: "e2e-no-mail",
    docker: true,
    globs: ["e2e/specs/no-mail-invite.spec.ts"],
    watch: [...IMAGE_INPUTS, "e2e/**"],
    command: pnpm("run", "e2e", "--project", "no-mail"),
  },
  {
    name: "image-smoke",
    docker: true,
    globs: ["docker/Dockerfile*"],
    watch: IMAGE_INPUTS,
    command: pnpm("run", "image-smoke"),
  },
  {
    name: "quick-start",
    docker: true,
    globs: ["scripts/quick-start.mjs"],
    watch: [...IMAGE_INPUTS, "README.md", "scripts/quick-start.mjs"],
    command: pnpm("run", "quick-start"),
  },
  { name: "upgrade", docker: true, globs: ["e2e/upgrade/**"], command: pnpm("run", "upgrade") },
  {
    name: "semgrep",
    docker: true,
    globs: ["**/*.{js,mjs,cjs,ts,tsx}"],
    command: container("semgrep", [
      "semgrep",
      "scan",
      "--config",
      ".semgrep",
      "--error",
      "--metrics=off",
      "--disable-version-check",
      "--exclude",
      "node_modules",
      "--exclude",
      ".artifacts",
      "--exclude",
      "dist",
      ".",
    ]),
  },
  {
    name: "gitleaks",
    docker: true,
    globs: ["**/*"],
    command: container(
      "gitleaks",
      ["git", "--redact", "--no-banner", "--no-color", "--exit-code", "1", ...gitleaksRange, "."],
      [...trustMount, ...linkedGit(root)],
    ),
    scans: /(\d+) commits scanned/,
    range: process.env.GITLEAKS_LOG_OPTS,
  },
  {
    name: "osv-scanner",
    docker: true,
    globs: ["pnpm-lock.yaml", "packages/sdk-python/requirements.txt"],
    command: container("osv-scanner", [
      "scan",
      "source",
      "--lockfile",
      "pnpm-lock.yaml",
      "--lockfile",
      "packages/sdk-python/requirements.txt",
    ]),
  },
  {
    name: "actionlint",
    docker: true,
    globs: [workflowFiles[0]],
    command: container("actionlint", ["-color"]),
    appendFiles: true,
  },
  {
    name: "zizmor",
    docker: true,
    globs: workflowFiles,
    command: container("zizmor", ["--pedantic", "--offline", "--no-progress"]),
    appendFiles: true,
  },
  { name: "audit", globs: ["pnpm-lock.yaml"], command: pnpm("audit", "--audit-level=high") },
  {
    name: "supply-chain",
    globs: ["pnpm-lock.yaml", "pnpm-workspace.yaml", "package.json", "{apps,packages}/*/package.json"],
    command: node("packages/testkit/scripts/supply-chain.mjs"),
  },
  {
    name: "commit-message",
    globs: ["commitlint.config.mjs"],
    command: node(binOf("@commitlint/cli", "commitlint"), "--config", "commitlint.config.mjs"),
    input: gitMessage,
  },
];

export function loadPlaceholders(file) {
  return JSON.parse(readFileSync(file, "utf8"));
}

function expand(globs, cwd) {
  const exclude = (name) => SKIPPED_DIRS.has(name);
  const files = globs.flatMap((pattern) => globSync(pattern, { cwd, exclude }));
  return [...new Set(files.map((file) => file.replaceAll("\\", "/")))].sort();
}

function refusal(files, isPlaceholder) {
  if (isPlaceholder)
    return files.length > 0 ? "listed as a placeholder but already has files; remove its line" : null;
  return files.length === 0 ? "ran nothing" : null;
}

const dockerRuns = () => spawnSync("docker", ["info"], { stdio: "ignore" }).status === 0;

function skippedTests(step, stdout, cwd) {
  if (step.skips === "node-test") return tapCounts(stdout).skipped;
  const file = join(cwd, step.skips.json);
  if (!existsSync(file)) return Number.NaN;
  const report = JSON.parse(readFileSync(file, "utf8"));
  return report.numPendingTests + report.numTodoTests;
}

// Vitest cannot print an error thrown by the TypeScript global setup (a vite module-runner crash hides it), so a
// missing variable is named here instead of surfacing as "No test files found".
function missingEnv(step) {
  const name = (step.env ?? []).find((variable) => !process.env[variable]);
  if (!name) return null;
  const store = step.env.includes("SHOUTORY_TEST_S3_URL") ? " and the S3 simulator" : "";
  return `${name} is not set; this step needs the local database${store} of the README`;
}

// Windows refuses a command line of more than 32767 characters, so the files go to the command in batches under it.
const BATCH_CHARS = 20_000;
function fileBatches(files) {
  const batches = [[]];
  let size = 0;
  for (const file of files) {
    if (size + file.length + 1 > BATCH_CHARS && batches.at(-1).length > 0) {
      batches.push([]);
      size = 0;
    }
    batches.at(-1).push(file);
    size += file.length + 1;
  }
  return batches;
}

// Whether git reads the range and finds no added line of text in it; a binary file counts `-`, not a number.
function addsNoText(range, cwd) {
  const args = ["log", "--numstat", "--format=", ...range.split(/\s+/)];
  const log = spawnSync("git", args, { cwd, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  return log.status === 0 && !/^[1-9]\d*\t/m.test(log.stdout);
}

// A scan of no commit finds no leak and exits zero. Only a range that adds no text has no commit to count.
function scanned(step, stderr, cwd) {
  const count = step.scans.exec(stderr)?.[1];
  if (Number(count) > 0) return true;
  return count === "0" && Boolean(step.range) && addsNoText(step.range, cwd);
}

// Why one run of a step's command failed, or null.
function failureOf(step, run, cwd) {
  if (run.error) return `command could not start: ${run.error.message}`;
  if (run.status !== 0) return `command exited with ${run.status ?? run.signal}`;
  if (step.scans && !scanned(step, run.stderr, cwd)) return "scanned no commit";
  return null;
}

// Runs the command once per batch of files; the first failure ends it. Returns the failure text or the printed output.
function runBatches(step, files, cwd) {
  const [bin, ...args] = step.command;
  const input = step.input?.();
  const capture = step.skips === "node-test";
  const stdio = [
    input === undefined ? "inherit" : "pipe",
    capture ? "pipe" : "inherit",
    step.scans ? "pipe" : "inherit",
  ];
  const batches = step.appendFiles ? fileBatches(files) : [[]];
  let stdout = "";
  for (const batch of batches) {
    const run = spawnSync(bin, [...args, ...batch], {
      cwd,
      stdio,
      input,
      encoding: "utf8",
      maxBuffer: 256 * 1024 * 1024,
    });
    const printed = run.stdout ?? "";
    if (capture) process.stdout.write(printed);
    if (step.scans) process.stderr.write(run.stderr ?? "");
    const failure = failureOf(step, run, cwd);
    if (failure) return { error: failure };
    stdout += printed;
  }
  return { stdout };
}

function execute(step, files, cwd) {
  if (step.docker && !dockerRuns()) return "Docker is not running; start it, this step runs a container";
  const unset = missingEnv(step);
  if (unset) return unset;
  const shard = shardOf(step);
  if (shard && !/^\d+\/\d+$/.test(shard)) return `${step.shardEnv} must be index/count, not "${shard}"`;
  if (step.skips?.json) rmSync(join(cwd, step.skips.json), { force: true }); // a stale report proves nothing
  const sharded = shard ? { ...step, command: [...step.command, `--shard=${shard}`] } : step;
  const { error, stdout } = runBatches(sharded, files, cwd);
  if (error) return error;
  if (!step.skips) return null;
  const skipped = skippedTests(step, stdout, cwd);
  if (Number.isNaN(skipped)) return "the test run printed no skip count";
  return skipped === 0 ? null : `${skipped} skipped or todo test(s) reported; a skipped test is a failure`;
}

const shardOf = (step) => (step.shardEnv ? process.env[step.shardEnv] : undefined);

function printFiles(name, files, log) {
  log(`== ${name}: ${files.length} file(s)`);
  for (const file of files) log(`   ${file}`);
}

// The files a sharded run took are known only from its report, not from the step's globs.
function reportedFiles(step, cwd) {
  const file = join(cwd, step.skips.json);
  if (!existsSync(file)) return [];
  const { testResults } = JSON.parse(readFileSync(file, "utf8"));
  return testResults.map(({ name }) => relative(cwd, name).replaceAll("\\", "/")).sort();
}

const listsFromReport = (step) => Boolean(shardOf(step) && step.skips?.json);

// A step that names its files fails for one that is gone, not only when none is left.
function missingNamed(step, cwd) {
  if (!step.named) return null;
  const literal = step.globs.filter((glob) => !/[*?{]/.test(glob));
  const missing = literal.filter((file) => !existsSync(join(cwd, file)));
  return missing.length === 0 ? null : `listed file(s) missing: ${missing.join(", ")}`;
}

function unreported(step, files, cwd) {
  if (!step.named || !step.skips?.json) return null;
  const ran = new Set(reportedFiles(step, cwd));
  const missing = files.filter((file) => !ran.has(file));
  return missing.length === 0 ? null : `not in the test report: ${missing.join(", ")}`;
}

function executeAndList(step, files, cwd, log) {
  const error = execute(step, files, cwd) ?? unreported(step, files, cwd);
  if (!listsFromReport(step)) return error;
  const ran = reportedFiles(step, cwd);
  printFiles(`${step.name} (shard ${shardOf(step)})`, ran, log);
  return error ?? (ran.length === 0 ? "ran nothing" : null);
}

function runStep(step, { cwd, placeholders, reasons, outputFile, log }) {
  const isPlaceholder = placeholders.includes(step.name);
  const leftOut = step.leftOut ?? [];
  const files = expand(step.globs ?? [], cwd).filter((file) => !leftOut.includes(file));
  if (!listsFromReport(step)) printFiles(step.name, files, log);
  for (const file of leftOut) log(`   not run without Docker, CI runs it: ${file}`);
  const failure = missingNamed(step, cwd) ?? refusal(files, isPlaceholder);
  if (failure) {
    log(`-- ${step.name}: FAIL, ${failure}`);
    return false;
  }
  if (isPlaceholder) {
    log(`-- ${step.name}: not applicable yet: ${reasons[step.name] ?? "listed as a placeholder"}`);
    if (outputFile) appendFileSync(outputFile, "placeholder=true\n");
    return true;
  }
  const error = executeAndList(step, files, cwd, log);
  log(`-- ${step.name}: ${error ? `FAIL, ${error}` : "pass"}`);
  return error === null;
}

export function runSteps(
  steps,
  { cwd = root, placeholders = [], reasons = {}, outputFile, log = console.log } = {},
) {
  const results = steps.map((step) => runStep(step, { cwd, placeholders, reasons, outputFile, log }));
  return results.every(Boolean) ? 0 : 1;
}

// A change to the check command or the workflow can affect any step, so it selects them all.
const CHECK_FILES = ["scripts/verify.mjs", ".github/workflows/ci.yml"];

// A narrowed step runs only the test files that import a changed file, directly or through other modules
// (https://vitest.dev/guide/recipes/affected-tests, read 2026-11-25). A change to a file the tests read without
// importing it reruns the whole suite (https://vitest.dev/config/forcereruntriggers, read 2026-11-25). Vitest matches
// these against absolute paths, so each pattern starts with `**/`; the first three are its defaults.
export const RERUN_TRIGGERS = [
  "**/package.json",
  "**/vitest.config.*",
  "**/vite.config.*",
  "**/packages/db/migrations/*.sql",
  "**/docker/postgres/init.sql",
  "**/test/fixtures/**",
  "**/pnpm-lock.yaml",
  "**/tsconfig*.json",
];
const narrowed = (step, base) => ({
  ...step,
  command: [...step.command, "--changed", base, "--passWithNoTests"],
});

export function affectedSteps(steps, { changed, base, all = false, ref = process.env.GITHUB_REF } = {}) {
  const full =
    all ||
    changed === undefined ||
    ref === "refs/heads/main" ||
    ref?.startsWith("refs/tags/") ||
    changed.some((path) => CHECK_FILES.includes(path));
  if (full) return steps;
  return steps
    .filter(
      (step) => !step.watch || changed.some((path) => step.watch.some((glob) => matchesGlob(path, glob))),
    )
    .map((step) => (step.narrow && base ? narrowed(step, base) : step));
}

function changedPaths() {
  const git = (...args) => spawnSync("git", args, { cwd: root, encoding: "utf8" });
  const merge = git("merge-base", "origin/main", "HEAD");
  if (merge.status !== 0) return {};
  const base = merge.stdout.trim();
  // `--no-renames` lists a move as the old path and the new one, so leaving a watched folder still counts.
  const diff = git("diff", "--name-only", "--no-renames", "-z", base);
  const added = git("ls-files", "--others", "--exclude-standard", "-z");
  if (diff.status !== 0 || added.status !== 0) return {};
  return { changed: pathsFromNul(diff.stdout, added.stdout), base };
}

// NUL-separated, so a name with a space, a quote or a newline stays one path.
export function pathsFromNul(...outputs) {
  return outputs.flatMap((output) => output.split("\0")).filter(Boolean);
}

// The quick run: the fast steps, the unit files of the small packages that changed, and the tests that read the database
// catalogue (grants, policies, definers, routes, jobs and queue claims). Those last need the local database, not the file
// store.
const QUICK = ["typecheck", "lint", "knip", "messages", "invariants", "testkit-contract", "guard"];
const SMALL_PACKAGES = ["packages/cli", "packages/sdk-node", "packages/provider-sdk", "packages/providers/*"];
// These two files run containers. Without Docker the quick run leaves them out by name.
const NEEDS_DOCKER = ["ci-semgrep", "api-compat"].map(
  (name) => `packages/testkit/test/contract/${name}.test.mjs`,
);
const CATALOGUE_TESTS = [
  ...[
    "rls-catalog",
    "rls/isolation-matrix",
    "schema-drift",
    "migrate",
    "ops",
    "definer-role-catalog",
    "definer-registry",
    "runtime-grants",
    "auth-grants",
    "data-categories",
    "event-catalogue",
    "api-key-scope-catalog",
    "forward-keys",
    "claims.horizon",
    "dropped-answers",
  ].map((name) => `packages/db/test/integration/${name}.test.ts`),
  ...["route-deny-matrix", "worker-jobs", "custom-role-route-codes"].map(
    (name) => `apps/api/test/integration/${name}.test.ts`,
  ),
];

// Without Docker, a change to what a left-out file checks leaves the quick line red until that file has its own receipt.
const OWED_BY = [
  // This file pins the rules' image.
  [NEEDS_DOCKER[0], [".semgrep/**", "scripts/verify.mjs", NEEDS_DOCKER[0]]],
  [NEEDS_DOCKER[1], ["apps/api/openapi/**", "scripts/api-compat.mjs", NEEDS_DOCKER[1]]],
];

export function owedReceipts(changed, docker) {
  if (docker) return [];
  const touched = (globs) =>
    changed === undefined || changed.some((path) => globs.some((glob) => matchesGlob(path, glob)));
  return OWED_BY.filter(([, globs]) => touched(globs)).map(([file]) => file);
}

/** The quick check with its receipt. Answers the exit status. */
export function checkedRun({ cwd = root, steps, owed = [], log = console.log, ...options }) {
  let status = 1;
  withReceipts({ cwd, kind: "quick", files: [null], log }, (tree) => {
    status = runSteps(steps, { cwd, log, ...options });
    const unmet = tree === undefined ? [] : owed.filter((file) => !greenFor(cwd, tree, file));
    for (const file of unmet)
      log(
        `== no green receipt: what ${file} checks has changed; run it with Docker: pnpm verify --files ${file}`,
      );
    if (unmet.length > 0) status = 1;
    return () => status === 0;
  });
  return status;
}

// With no known merge base nothing says which packages changed, so all of them run.
function smallUnitSteps(changed) {
  const touched = (dir) => changed === undefined || changed.some((path) => matchesGlob(path, `${dir}/**`));
  const dirs = SMALL_PACKAGES.filter(touched);
  if (dirs.length === 0) return [];
  return [
    {
      name: "unit (changed packages)",
      globs: dirs.map((dir) => `${dir}/src/**/*.test.ts`),
      ...vitest("unit-packages", "unit"),
      appendFiles: true,
      named: true,
    },
  ];
}

function quickSteps(steps, { docker, changed }) {
  const integration = steps.find((step) => step.name === "integration");
  const catalogue = {
    ...integration,
    name: "integration (catalogue)",
    globs: CATALOGUE_TESTS,
    env: integration.env.filter((name) => name !== "SHOUTORY_TEST_S3_URL"),
    appendFiles: true,
    shardEnv: undefined,
    named: true,
  };
  const fast = steps
    .filter((step) => QUICK.includes(step.name))
    .map((step) => (step.name === "testkit-contract" && !docker ? { ...step, leftOut: NEEDS_DOCKER } : step));
  return [...fast, ...smallUnitSteps(changed), catalogue];
}

export function selectSteps(argv, options = {}) {
  if (argv.includes("--quick")) {
    // Only `--quick` alone writes a receipt, so anything beside it would run the check and leave none.
    if (argv.length > 1) throw new Error("--quick takes no other argument");
    return quickSteps(STEPS, {
      docker: options.docker ?? dockerRuns(),
      changed: "changed" in options ? options.changed : changedPaths().changed,
    });
  }
  const at = argv.indexOf("--only");
  if (at >= 0) {
    const chosen = STEPS.filter((step) => step.name === argv[at + 1]);
    if (chosen.length === 0)
      throw new Error(`unknown step ${argv[at + 1]}; steps: ${STEPS.map((s) => s.name)}`);
    return chosen;
  }
  const all = argv.includes("--all");
  const { changed, base } = all ? {} : changedPaths();
  const chosen = affectedSteps(STEPS, { changed, base, all });
  if (!all && changed === undefined && chosen === STEPS)
    console.log("== origin/main is not known here: running every step");
  const names = new Set(chosen.map((step) => step.name));
  const skipped = STEPS.filter((step) => !names.has(step.name)).map((step) => step.name);
  for (const step of chosen.filter((each) => !STEPS.includes(each)))
    console.log(`== ${step.name}: only the test files that import a changed file (since ${base})`);
  if (skipped.length > 0) console.log(`== skipped, no watched path changed: ${skipped.join(", ")}`);
  return chosen;
}

if (import.meta.main) {
  const entries = loadPlaceholders(join(root, ".github/ci-placeholders.json"));
  const reasons = Object.fromEntries(entries.map((entry) => [entry.name, entry.reason]));
  const placeholders = entries.map((entry) => entry.name);
  const outputFile = process.env.GITHUB_OUTPUT;
  // Not process.exit: a step's printed output is written to a pipe asynchronously, and exiting at once cuts it off
  // mid-line, which hid the failing test of a failed step in CI.
  const argv = process.argv.slice(2);
  const options = { placeholders, reasons, outputFile };
  if (argv[0] === "--files") {
    const integration = STEPS.find((step) => step.name === "integration");
    process.exitCode = runFiles(namedFiles(argv.slice(1), root), {
      cwd: root,
      vitest: node(binOf("vitest", "vitest"), "run"),
      databaseEnv: integration.env.filter((name) => name !== "SHOUTORY_TEST_S3_URL"),
    });
  } else if (argv.length === 1 && argv[0] === "--quick") {
    const docker = dockerRuns();
    const { changed } = changedPaths();
    const steps = selectSteps(argv, { docker, changed });
    process.exitCode = checkedRun({ steps, owed: owedReceipts(changed, docker), ...options });
  } else {
    process.exitCode = runSteps(selectSteps(argv), options);
  }
}
