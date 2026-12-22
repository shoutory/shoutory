import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const specs = join(root, "e2e/specs");
const spec = "rtl-visual.spec.ts";
const baselines = join(specs, `${spec}-snapshots`);
// Playwright's own template when a project sets none (the installed version's default for a screenshot).
const DEFAULT_TEMPLATE =
  "{snapshotDir}/{testFileDir}/{testFileName}-snapshots/{arg}{-projectName}{-snapshotSuffix}{ext}";
// The pictures are made on Linux, as in CI; a listing never runs a test, so the platform here is the baselines'.
const PLATFORM = "linux";

function visualCells() {
  const cli = join(root, "node_modules/@playwright/test/cli.js");
  const args = ["test", "--list", "--reporter=json", "--config", "e2e/playwright.config.ts"];
  const env = { ...process.env, DOCKER_HOST: "tcp://127.0.0.1:1" };
  delete env.SHOUTORY_E2E_SHARD;
  const run = spawnSync(process.execPath, [cli, ...args], {
    cwd: root,
    env,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  assert.equal(run.status, 0, run.stderr);
  const walk = (suite) => [
    ...(suite.specs ?? []).flatMap((one) =>
      one.file === spec ? one.tests.map((cell) => ({ project: cell.projectName, title: one.title })) : [],
    ),
    ...(suite.suites ?? []).flatMap(walk),
  ];
  return JSON.parse(run.stdout)
    .suites.flatMap(walk)
    .filter((cell) => cell.project.startsWith("visual"));
}

function pathOf(template, project, title) {
  const match = /^visual: the (\S+) (?:screen|page) matches its baseline \((\d+) px, (\w+), (\w+)\)$/.exec(
    title,
  );
  assert.ok(match, `unreadable visual title: ${title}`);
  const arg = `${match[1]}-${match[2]}-${match[3]}-${match[4]}`;
  const tokens = {
    snapshotDir: specs,
    testFileDir: "",
    testFileName: spec,
    arg,
    projectName: project,
    snapshotSuffix: PLATFORM,
    ext: ".png",
  };
  const filled = template.replace(/\{([^\w}])?(\w+)\}/g, (_, before, name) =>
    tokens[name] ? `${before ?? ""}${tokens[name]}` : "",
  );
  return resolve(filled).replaceAll("\\", "/");
}

const DISPATCHED = "workflow_dispatch";

// A run that is started to take new pictures has none for a new screen yet. Every other run is strict.
function pictureProblems({ missing, orphaned }, env) {
  const pending = env.GITHUB_EVENT_NAME === DISPATCHED && env.SHOUTORY_VISUAL_PICTURES_PENDING === "true";
  const problems = [];
  if (missing > 0 && !pending) problems.push(`${missing} cell(s) have no baseline`);
  if (orphaned > 0) problems.push(`${orphaned} baseline(s) have no cell`);
  return problems;
}

const DISPATCH = { GITHUB_EVENT_NAME: DISPATCHED, SHOUTORY_VISUAL_PICTURES_PENDING: "true" };
const PUSH = { ...DISPATCH, GITHUB_EVENT_NAME: "push" };
const MISSING = { missing: 1, orphaned: 0 };
const ORPHANED = { missing: 0, orphaned: 1 };
const PICTURE_CASES = [
  ["nothing wrong on main", { missing: 0, orphaned: 0 }, PUSH, 0],
  ["missing on a push", MISSING, PUSH, 1],
  ["missing on a pull request", MISSING, { ...DISPATCH, GITHUB_EVENT_NAME: "pull_request" }, 1],
  ["missing locally", MISSING, {}, 1],
  [
    "missing in a dispatch that takes none",
    MISSING,
    { ...DISPATCH, SHOUTORY_VISUAL_PICTURES_PENDING: "false" },
    1,
  ],
  ["missing in a dispatch with no input", MISSING, { ...DISPATCH, SHOUTORY_VISUAL_PICTURES_PENDING: "" }, 1],
  ["missing in a picture run", MISSING, DISPATCH, 0],
  ["orphaned in a picture run", ORPHANED, DISPATCH, 1],
  ["orphaned on main", ORPHANED, PUSH, 1],
  ["both on main", { missing: 1, orphaned: 1 }, PUSH, 2],
];

test("a missing picture passes only in a dispatched picture run, and an orphaned one never passes", () => {
  for (const [label, found, env, problems] of PICTURE_CASES) {
    assert.equal(pictureProblems(found, env).length, problems, label);
  }
});

test("every committed baseline is the path one listed visual cell resolves to, and every visual cell resolves to a baseline", async () => {
  const { VISUAL_SNAPSHOT_PATH } = await import(pathToFileURL(join(root, "e2e/support/visual.ts")).href);
  const template = VISUAL_SNAPSHOT_PATH ?? DEFAULT_TEMPLATE;
  const cells = visualCells();
  assert.ok(cells.length > 0, "no visual cell is listed");
  const wanted = new Map(cells.map((cell) => [pathOf(template, cell.project, cell.title), cell.title]));
  const committed = new Set(
    readdirSync(baselines).map((file) => resolve(baselines, file).replaceAll("\\", "/")),
  );
  const missing = [...wanted.keys()].filter((path) => !committed.has(path));
  const orphaned = [...committed].filter((path) => !wanted.has(path));
  assert.deepEqual(
    pictureProblems({ missing: missing.length, orphaned: orphaned.length }, process.env),
    [],
    `a cell has no baseline (${missing[0]}) or a baseline has no cell (${orphaned[0]})`,
  );
});
