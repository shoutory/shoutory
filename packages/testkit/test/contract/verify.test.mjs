import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  affectedSteps,
  linkedGit,
  loadPlaceholders,
  pathsFromNul,
  RERUN_TRIGGERS,
  runSteps,
  STEPS,
  selectSteps,
} from "../../../../scripts/verify.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const ok = [process.execPath, "-e", ""];
const bad = [process.execPath, "-e", "process.exit(3)"];

function run(steps, { files = {}, placeholders = [], before } = {}) {
  const cwd = mkdtempSync(join(tmpdir(), "verify-"));
  try {
    for (const [name, content] of Object.entries(files)) {
      mkdirSync(dirname(join(cwd, name)), { recursive: true });
      writeFileSync(join(cwd, name), content);
    }
    before?.(cwd);
    const lines = [];
    const status = runSteps(steps, { cwd, placeholders, log: (line) => lines.push(line) });
    return { status, output: lines.join("\n") };
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

const withFile = { files: { "src/a.txt": "a" } };

test("a passing step prints the files it ran", () => {
  const { status, output } = run([{ name: "alpha", globs: ["src/*.txt"], command: ok }], withFile);
  assert.equal(status, 0);
  assert.match(output, /alpha/);
  assert.match(output, /src[\\/]a\.txt/);
});

test("a failing step prints its files and fails the run", () => {
  const { status, output } = run([{ name: "alpha", globs: ["src/*.txt"], command: bad }], withFile);
  assert.notEqual(status, 0);
  assert.match(output, /src[\\/]a\.txt/);
});

test("a step that appends its files runs in batches, so a long list never overflows the command line", () => {
  const files = Object.fromEntries(
    Array.from({ length: 1000 }, (_, n) => [`src/${String(n).padStart(4, "0")}-${"x".repeat(90)}.txt`, "a"]),
  );
  // The command fails when one call gets more than 250 files, which a single call of all 1000 would.
  const command = [process.execPath, "-e", "process.exit(process.argv.length - 1 > 250 ? 3 : 0)"];
  const { status, output } = run([{ name: "gamma", globs: ["src/*.txt"], command, appendFiles: true }], {
    files,
  });
  assert.equal(status, 0);
  assert.match(output, /gamma: 1000 file/);
});

test("a step that ran nothing fails unless it is a listed placeholder", () => {
  const steps = [{ name: "beta", globs: ["none/*.txt"], command: ok }];
  const failing = run(steps);
  assert.notEqual(failing.status, 0);
  assert.match(failing.output, /beta/);
  assert.equal(run(steps, { placeholders: ["beta"] }).status, 0);
});

test("a listed placeholder that already has files fails, so its line must be removed", () => {
  const steps = [{ name: "delta", globs: ["src/*.txt"], command: ok }];
  assert.notEqual(run(steps, { ...withFile, placeholders: ["delta"] }).status, 0);
});

test("every placeholder entry names a real step and gives a reason in words", () => {
  const entries = loadPlaceholders(join(root, ".github/ci-placeholders.json"));
  const names = new Set(STEPS.map((step) => step.name));
  for (const entry of entries) {
    assert.ok(names.has(entry.name), `unknown step ${entry.name}`);
    assert.match(entry.reason, /\w+ \w+/);
  }
});

const FEATURE = "refs/heads/feature";
const selected = (changed, options = {}) =>
  affectedSteps(STEPS, { changed, ref: FEATURE, ...options }).map((step) => step.name);
const ALWAYS = ["unit", "lint", "typecheck", "gitleaks"];

const SELECTIONS = [
  ["docs only", ["docs/guide/x.md"], {}, ["unit", ...ALWAYS], ["e2e", "image-smoke"]],
  ["a web source", ["apps/web/src/a.tsx"], {}, ["e2e", "image-smoke"], []],
  // The api, db, core and provider packages leave the browser and image steps to the full run on main.
  ["an api source", ["apps/api/src/a.ts"], {}, ALWAYS, ["e2e", "image-smoke"]],
  ["a core package", ["packages/core/src/a.ts"], {}, ALWAYS, ["e2e", "image-smoke"]],
  ["a db migration", ["packages/db/migrations/0018_x.sql"], {}, ["unit", ...ALWAYS], ["e2e", "image-smoke"]],
  ["a spec only", ["e2e/specs/a.spec.ts"], {}, ["e2e"], ["image-smoke"]],
  ["the Dockerfile", ["docker/Dockerfile"], {}, ["e2e", "image-smoke"], []],
  // A move lists the old path and the new one (`--no-renames`), so leaving a watched folder still selects the steps.
  [
    "a file moved out of a watched folder",
    ["apps/web/src/a.tsx", "packages/testkit/src/a.tsx"],
    {},
    ["e2e", "image-smoke"],
    [],
  ],
  ["the lockfile", ["pnpm-lock.yaml"], {}, ["e2e", "image-smoke"], []],
  ["the root tsconfig", ["tsconfig.json"], {}, ["e2e", "image-smoke"], []],
  ["the base tsconfig", ["tsconfig.base.json"], {}, ["e2e", "image-smoke"], []],
  ["the docker ignore file", [".dockerignore"], {}, ["e2e", "image-smoke"], []],
  ["the image smoke script", ["scripts/image-smoke.mjs"], {}, ["e2e", "image-smoke"], []],
  ["the image smoke figures", ["scripts/image-smoke-figures.mjs"], {}, ["e2e", "image-smoke"], []],
  ["a test-kit source", ["packages/testkit/src/a.ts"], {}, ALWAYS, ["e2e", "image-smoke"]],
  ["the check command", ["scripts/verify.mjs"], {}, STEPS.map((step) => step.name), []],
  ["the workflow", [".github/workflows/ci.yml"], {}, STEPS.map((step) => step.name), []],
  ["docs only with --all", ["docs/guide/x.md"], { all: true }, STEPS.map((step) => step.name), []],
  ["docs only on main", ["docs/guide/x.md"], { ref: "refs/heads/main" }, STEPS.map((step) => step.name), []],
  [
    "docs only on a tag",
    ["docs/guide/x.md"],
    { ref: "refs/tags/v1.0.0" },
    STEPS.map((step) => step.name),
    [],
  ],
  ["an unknown change set", undefined, {}, STEPS.map((step) => step.name), []],
];

test("each changed path selects exactly its steps", () => {
  for (const [label, changed, options, included, excluded] of SELECTIONS) {
    const names = selected(changed, options);
    for (const name of included) assert.ok(names.includes(name), `${label}: ${name} must run`);
    for (const name of excluded) assert.ok(!names.includes(name), `${label}: ${name} must not run`);
  }
});

const integrationOf = (changed, options) =>
  affectedSteps(STEPS, { changed, base: "base-sha-1", ref: FEATURE, ...options }).find(
    (step) => step.name === "integration",
  ).command;

test("a branch runs only the integration files that import a changed file; main, --all and the check command run all", () => {
  for (const [label, changed, options, narrowed] of [
    ["an api source on a branch", ["apps/api/src/a.ts"], {}, true],
    ["an api source on main", ["apps/api/src/a.ts"], { ref: "refs/heads/main" }, false],
    ["an api source with --all", ["apps/api/src/a.ts"], { all: true }, false],
    ["the check command on a branch", ["scripts/verify.mjs"], {}, false],
    ["no known merge base", ["apps/api/src/a.ts"], { base: undefined }, false],
  ]) {
    const command = integrationOf(changed, options).join(" ");
    assert.equal(command.includes("--changed base-sha-1 --passWithNoTests"), narrowed, label);
  }
});

// Vitest's own matcher, applied as it applies the triggers: to the absolute path git reports.
const requireFromVitest = createRequire(createRequire(join(root, "package.json")).resolve("vitest"));
const triggers = requireFromVitest("picomatch")(RERUN_TRIGGERS, { dot: true });

test("a file the integration tests read without importing reruns them all on a branch", () => {
  for (const [path, reruns] of [
    ["packages/db/migrations/0046_x.sql", true],
    ["docker/postgres/init.sql", true],
    ["apps/api/test/fixtures/photo.png", true],
    ["apps/api/package.json", true],
    ["pnpm-lock.yaml", true],
    ["apps/api/src/a.ts", false],
  ]) {
    assert.equal(triggers(join(root, path).replaceAll("\\", "/")), reruns, path);
  }
});

test("every workspace the Dockerfile COPYs still gets the browser and image steps on main", () => {
  const dockerfile = readFileSync(join(root, "docker/Dockerfile"), "utf8");
  const copied = [...dockerfile.matchAll(/^COPY --from=build \/app\/((?:apps|packages)\/[^/\s]+)\//gm)].map(
    (match) => match[1],
  );
  assert.ok(copied.length > 0, "no COPY of a workspace was found");
  for (const dir of new Set(copied)) {
    const names = selected([`${dir}/src/a.ts`], { ref: "refs/heads/main" });
    assert.ok(names.includes("e2e") && names.includes("image-smoke"), `${dir}: main must run both`);
  }
});

const quick = (options = {}) => selectSteps(["--quick"], { docker: true, changed: [], ...options });
const catalogueOf = () => quick().find((step) => step.name === "integration (catalogue)");
const UNIT = "unit (changed packages)";

test("--quick runs exactly the fast steps and the database catalogue files", () => {
  assert.deepEqual(
    quick().map((step) => step.name),
    [
      "typecheck",
      "lint",
      "knip",
      "messages",
      "testkit-contract",
      "invariants",
      "guard",
      "integration (catalogue)",
    ],
  );
  const catalogue = catalogueOf();
  assert.ok(catalogue.globs.includes("packages/db/test/integration/claims.horizon.test.ts"));
  assert.ok(catalogue.globs.includes("packages/db/test/integration/dropped-answers.test.ts"));
  assert.ok(catalogue.named, "a listed file that is gone or did not run must fail");
  for (const file of catalogue.globs) assert.ok(existsSync(join(root, file)), `missing: ${file}`);
  assert.ok(catalogue.appendFiles, "the files must reach the test command");
  assert.ok(!catalogue.env.includes("SHOUTORY_TEST_S3_URL"), "the catalogue files need no file store");
  assert.ok(catalogue.command.includes("integration-horizon"));
});

test("--quick with any other argument is refused, not run without its receipt", () => {
  for (const argv of [
    ["--quick", "--all"],
    ["--all", "--quick"],
    ["--quick", "--only", "lint"],
  ]) {
    assert.throws(() => selectSteps(argv, { docker: true, changed: [] }), /--quick takes no other argument/);
  }
});

test("a node step fails on a skipped or todo suite that its summary counts as none", () => {
  for (const [line, status] of [
    ["ok 1 - a suite # SKIP", 1],
    ["    ok 1 - a suite # TODO later", 1],
    ["ok 1 - a name \\# SKIP", 0],
  ]) {
    const printed = `${line}\n# pass 1\n# skipped 0\n# todo 0\n`;
    const command = [process.execPath, "-e", `process.stdout.write(${JSON.stringify(printed)})`];
    const step = { name: "alpha", globs: ["src/a.txt"], command, skips: "node-test" };
    assert.equal(run([step], withFile).status, status, line);
  }
});

test("without a database the catalogue step fails by name and the steps after it still run", () => {
  const saved = process.env.SHOUTORY_TEST_ADMIN_URL;
  delete process.env.SHOUTORY_TEST_ADMIN_URL;
  const lines = [];
  try {
    const after = { name: "after", globs: ["package.json"], command: ok };
    const status = runSteps([catalogueOf(), after], { log: (line) => lines.push(line) });
    assert.notEqual(status, 0);
  } finally {
    if (saved !== undefined) process.env.SHOUTORY_TEST_ADMIN_URL = saved;
  }
  const output = lines.join("\n");
  assert.match(output, /integration \(catalogue\): FAIL, SHOUTORY_TEST_ADMIN_URL is not set/);
  assert.doesNotMatch(
    output,
    /S3/,
    "the catalogue files need no file store, so the reader is not sent to it",
  );
  assert.match(output, /after: pass/);
});

const SMALL = ["packages/cli", "packages/sdk-node", "packages/provider-sdk", "packages/providers/*"];

test("--quick runs the unit files of the small packages that changed, and of all when the base is unknown", () => {
  for (const [label, changed, dirs] of [
    ["nothing changed", [], []],
    ["an app only", ["apps/api/src/a.ts"], []],
    ["the CLI", ["packages/cli/src/a.ts"], ["packages/cli"]],
    ["one provider", ["packages/providers/telegram/src/a.ts"], ["packages/providers/*"]],
    ["an unknown base", undefined, SMALL],
  ]) {
    const unit = quick({ changed }).find((step) => step.name === UNIT);
    assert.deepEqual(
      unit?.globs ?? [],
      dirs.map((dir) => `${dir}/src/**/*.test.ts`),
      label,
    );
    if (unit) assert.ok(unit.named && unit.appendFiles, label);
  }
});

const DOCKER_ROWS = [
  "packages/testkit/test/contract/ci-semgrep.test.mjs",
  "packages/testkit/test/contract/api-compat.test.mjs",
];

test("without Docker --quick leaves the two files that need it out by name and says CI runs them", () => {
  for (const docker of [true, false]) {
    const step = quick({ docker }).find((one) => one.name === "testkit-contract");
    const lines = [];
    runSteps([{ ...step, command: ok, skips: undefined }], { log: (line) => lines.push(line) });
    const output = lines.join("\n");
    for (const file of DOCKER_ROWS) {
      assert.ok(existsSync(join(root, file)), `missing: ${file}`);
      assert.equal(output.includes(`   ${file}`), docker, `${file} listed as run, Docker ${docker}`);
      assert.equal(
        output.includes(`not run without Docker, CI runs it: ${file}`),
        !docker,
        `${file} named as left out, Docker ${docker}`,
      );
    }
  }
});

test("a listed file that was renamed fails the step by name", () => {
  const step = { name: "eta", globs: ["src/a.txt", "src/renamed.txt"], command: ok, named: true };
  const { status, output } = run([step], withFile);
  assert.notEqual(status, 0);
  assert.match(output, /eta: FAIL, listed file\(s\) missing: src\/renamed\.txt/);
});

// Stands in for vitest: its report holds one of the two files it was given.
const PARTIAL_VITEST = `
import { writeFileSync } from "node:fs";
const testResults = [{ name: process.cwd() + "/src/a.txt" }];
writeFileSync("report.json", JSON.stringify({ numPendingTests: 0, numTodoTests: 0, testResults }));
`;

test("a listed file that is not in the test report fails the step", () => {
  const step = {
    name: "theta",
    globs: ["src/a.txt", "src/b.txt"],
    command: [process.execPath, "fake.mjs"],
    skips: { json: "report.json" },
    named: true,
  };
  const files = { "fake.mjs": PARTIAL_VITEST, "src/a.txt": "a", "src/b.txt": "b" };
  const { status, output } = run([step], { files });
  assert.notEqual(status, 0);
  assert.match(output, /not in the test report: src\/b\.txt/);
});

// Stands in for vitest: it fails without the shard argument, and reports the one file the shard ran.
const FAKE_VITEST = `
import { writeFileSync } from "node:fs";
if (!process.argv.includes("--shard=1/2")) process.exit(3);
const testResults = [{ name: process.cwd() + "/src/ran.txt" }];
writeFileSync("report.json", JSON.stringify({ numPendingTests: 0, numTodoTests: 0, testResults }));
`;

test("a sharded step passes --shard and prints the files the shard ran, not every file", () => {
  assert.equal(STEPS.find((step) => step.name === "integration").shardEnv, "SHOUTORY_INTEGRATION_SHARD");
  const command = [process.execPath, "fake.mjs"];
  const skips = { json: "report.json" };
  const step = { name: "eps", globs: ["src/*.txt"], command, shardEnv: "SHARD_X", skips };
  const files = { "fake.mjs": FAKE_VITEST, "src/ran.txt": "a", "src/other.txt": "b" };
  process.env.SHARD_X = "1/2";
  try {
    const { status, output } = run([step], { files });
    assert.equal(status, 0, output);
    assert.match(output, /eps \(shard 1\/2\): 1 file/);
    assert.match(output, /src[\\/]ran\.txt/);
    assert.doesNotMatch(output, /src[\\/]other\.txt/);
  } finally {
    delete process.env.SHARD_X;
  }
});

test("a malformed shard value fails the step instead of running everything", () => {
  const step = { name: "zeta", globs: ["src/*.txt"], command: ok, shardEnv: "SHARD_X" };
  process.env.SHARD_X = "3";
  try {
    const { status, output } = run([step], withFile);
    assert.notEqual(status, 0);
    assert.match(output, /SHARD_X/);
  } finally {
    delete process.env.SHARD_X;
  }
});

const SCANS = [
  ["commits were scanned", "INF 12 commits scanned.", 0],
  ["no commit was scanned", "INF 0 commits scanned.", 1],
  ["the scan never says how many", "INF no leaks found", 1],
];

for (const [title, said, expected] of SCANS) {
  test(`the secret scan exits zero and ${title}`, () => {
    const { scans } = STEPS.find((step) => step.name === "gitleaks");
    const command = [process.execPath, "-e", `console.error(${JSON.stringify(said)})`];
    const { status, output } = run([{ name: "gitleaks", globs: ["src/*.txt"], scans, command }], withFile);
    assert.equal(status, expected);
    if (expected) assert.match(output, /scanned no commit/);
  });
}

// A repository with one commit, then `change` committed on it. A hook's GIT_DIR must not aim these at the real one.
function historyWith(cwd, change) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")));
  const who = ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false"];
  const git = (...args) => {
    const done = spawnSync("git", [...who, ...args], { cwd, env, encoding: "utf8" });
    assert.equal(done.status, 0, done.stderr);
  };
  const commit = () => {
    git("add", "--all");
    git("commit", "--quiet", "--no-verify", "--message", "c");
  };
  git("init", "--quiet");
  commit();
  git("tag", "base");
  change(cwd);
  commit();
}

const addLine = (cwd) => writeFileSync(join(cwd, "src/a.txt"), "a\nb\n");
const deleteAndAddBinary = (cwd) => {
  rmSync(join(cwd, "src/a.txt"));
  writeFileSync(join(cwd, "src/b.bin"), Buffer.from([0, 1, 2, 0]));
};

const EMPTY_SCANS = [
  ["a range with an added text line", "base..HEAD", addLine, 1],
  ["a range that only deletes and adds a binary", "base..HEAD", deleteAndAddBinary, 0],
  ["a range git cannot read", "gone..HEAD", deleteAndAddBinary, 1],
];

for (const [title, range, change, expected] of EMPTY_SCANS) {
  test(`a secret scan of no commit over ${title} exits ${expected}`, () => {
    const { scans } = STEPS.find((step) => step.name === "gitleaks");
    const command = [process.execPath, "-e", "console.error('INF 0 commits scanned.')"];
    const step = { name: "gitleaks", globs: ["src/*"], scans, range, command };
    const { status } = run([step], { ...withFile, before: (cwd) => historyWith(cwd, change) });
    assert.equal(status, expected);
  });
}

test("from a linked worktree the container also gets the repository the .git file points to", () => {
  const dir = mkdtempSync(join(tmpdir(), "linked-"));
  try {
    const common = join(dir, "main", ".git");
    const own = join(common, "worktrees", "other");
    mkdirSync(own, { recursive: true });
    mkdirSync(join(dir, "other"));
    writeFileSync(join(own, "commondir"), "../..\n");
    writeFileSync(join(dir, "other", ".git"), `gitdir: ${own.replaceAll("\\", "/")}\n`);
    assert.deepEqual(linkedGit(join(dir, "other")), [
      ...["--mount", `type=bind,source=${common},target=/git,readonly`],
      ...["-e", "GIT_DIR=/git/worktrees/other", "-e", "GIT_COMMON_DIR=/git", "-e", "GIT_WORK_TREE=/src"],
    ]);
    assert.deepEqual(linkedGit(join(dir, "main")), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the message step checks for missing texts and that the catalogs are as the extractor writes them", () => {
  const step = STEPS.find((one) => one.name === "messages");
  assert.deepEqual(step?.globs, ["apps/web/src/messages/*.po", "apps/web/src/**/*.{ts,tsx}"]);
  assert.deepEqual(step.command.slice(-4), ["--filter", "@shoutory/web", "run", "messages"]);
  const web = JSON.parse(readFileSync(new URL("../../../../apps/web/package.json", import.meta.url), "utf8"));
  assert.equal(web.scripts.messages, "lingui check missing && lingui check sync --clean");
});

// `--files` runs what it is given in one `vitest run`, whose projects must agree on their workers or be in their own group.
test("a unit file and a contract file named together both run", () => {
  const vitest = join(
    dirname(createRequire(join(root, "package.json")).resolve("vitest/package.json")),
    "vitest.mjs",
  );
  const files = [
    "packages/core/src/counting/count-text.test.ts",
    "packages/providers/discord/test/contract/limits.test.ts",
  ];
  const made = spawnSync(process.execPath, [vitest, "run", "--reporter=verbose", ...files], {
    cwd: root,
    encoding: "utf8",
  });
  const output = `${made.stdout}${made.stderr}`;
  assert.equal(made.status, 0, output);
  for (const file of files) assert.ok(output.includes(file), `${file} did not run:\n${output}`);
});

test("git's NUL-separated path lists keep a name with a space or a newline whole", () => {
  const diff = "docs/a b.md\0e2e/specs/x\ny.spec.ts\0";
  const added = "apps/web/src/new.tsx\0";
  assert.deepEqual(pathsFromNul(diff, added), [
    "docs/a b.md",
    "e2e/specs/x\ny.spec.ts",
    "apps/web/src/new.tsx",
  ]);
});
