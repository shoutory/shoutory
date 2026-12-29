import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { appendFileSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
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

// A run started to take new pictures, or for an early answer, may have none for a new screen yet. Every other run is
// strict.
function pictureProblems({ missing, orphaned }, env) {
  const pending = env.GITHUB_EVENT_NAME === DISPATCHED && env.SHOUTORY_VISUAL_PICTURES_PENDING === "true";
  const problems = [];
  if (missing > 0 && !pending) problems.push(`${missing} cell(s) have no baseline`);
  if (orphaned > 0) problems.push(`${orphaned} baseline(s) have no cell`);
  return problems;
}

// A run that passes with pictures missing says which: nobody reads the log of a green run, so the summary says it too.
function reportPending(missing, env, log = console.log) {
  if (missing.length === 0) return;
  const names = missing.map((path) => `- ${basename(path)}`);
  const text = [`${missing.length} screen picture(s) missing:`, ...names].join("\n");
  log(text);
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `${text}\n`);
}

// The check itself: what is wrong, and for a run that passes all the same, what it goes without.
function judgePictures({ missing, orphaned }, env, log) {
  const problems = pictureProblems({ missing: missing.length, orphaned: orphaned.length }, env);
  if (problems.length === 0) reportPending(missing, env, log);
  return problems;
}

test("a run that passes with pictures missing names them in its log and its job summary", () => {
  const folder = mkdtempSync(join(tmpdir(), "pictures-"));
  try {
    const summary = join(folder, "summary.md");
    const said = [];
    const env = { GITHUB_STEP_SUMMARY: summary };
    reportPending(["/x/specs/calendar-360-light-ar.png"], env, (text) => said.push(text));
    for (const text of [said.join("\n"), readFileSync(summary, "utf8")]) {
      assert.match(text, /1 screen picture\(s\) missing/);
      assert.match(text, /- calendar-360-light-ar\.png/);
    }
    reportPending([], env, (text) => said.push(text));
    assert.equal(said.length, 1, "nothing missing says nothing");
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

const DISPATCH = { GITHUB_EVENT_NAME: DISPATCHED, SHOUTORY_VISUAL_PICTURES_PENDING: "true" };
const PUSH = { ...DISPATCH, GITHUB_EVENT_NAME: "push" };
const GONE = "/x/specs/calendar-360-light-ar.png";
const MISSING = { missing: [GONE], orphaned: [] };
const ORPHANED = { missing: [], orphaned: [GONE] };
const PICTURE_CASES = [
  ["nothing wrong on main", { missing: [], orphaned: [] }, PUSH, 0],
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
  ["both on main", { missing: [GONE], orphaned: [GONE] }, PUSH, 2],
];

test("a missing picture passes only in a dispatch that says so and is then named; an orphaned one never passes", () => {
  for (const [label, found, env, problems] of PICTURE_CASES) {
    const said = [];
    assert.equal(judgePictures(found, env, (text) => said.push(text)).length, problems, label);
    const passesShort = problems === 0 && found.missing.length > 0;
    assert.equal(said.join("\n").includes("calendar-360-light-ar.png"), passesShort, label);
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
    judgePictures({ missing, orphaned }, process.env),
    [],
    `a cell has no baseline (${missing[0]}) or a baseline has no cell (${orphaned[0]})`,
  );
});
