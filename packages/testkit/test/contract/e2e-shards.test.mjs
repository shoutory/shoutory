import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const cli = join(root, "node_modules/@playwright/test/cli.js");
const SHARDS = JSON.parse(readFileSync(join(root, "e2e/shards.json"), "utf8"));
// The projects a shard may share with others: the journey that makes the founder, the seed of a shard without the
// founder's specs, and the two checks over what a shard's specs left behind.
const SHARED = ["journey", "seed", "secret-scan", "telemetry"];
// Listed in one project only: the seed makes the state the founder's specs make, the scan reads what the shard did.
const OWN_PROJECT = { "shard-setup.spec.ts": "seed", "secret-scan.spec.ts": "secret-scan" };

// The specs too long for one job, and the projects that share their tests between them.
const IN_PARTS = {
  "a11y.spec.ts": ["a11y-ar", "a11y-en"],
  "rtl-visual.spec.ts": [
    "visual-ar-1440",
    "visual-ar-390",
    "visual-ar-768",
    "visual-en-dark",
    "visual-en-light",
  ],
  "states.spec.ts": ["states-empty", "states-errors"],
};

// What `playwright test --list` reports for one shard (none = the whole run). Listing loads the specs and reports them;
// it never starts the global setup, and the dead Docker address makes a run that tried to start the stack fail here.
function listed(shard, ci = false, config = "e2e/playwright.config.ts", more = []) {
  const env = { ...process.env, DOCKER_HOST: "tcp://127.0.0.1:1" };
  env.SHOUTORY_E2E_SHARD = shard ?? "";
  if (shard === undefined) delete env.SHOUTORY_E2E_SHARD;
  if (ci) env.CI = "true";
  else delete env.CI;
  const args = ["test", "--list", "--reporter=json", "--config", config, ...more];
  const run = spawnSync(process.execPath, [cli, ...args], {
    cwd: root,
    env,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  return { run, report: run.status === 0 ? JSON.parse(run.stdout) : undefined };
}

const identities = (report) => {
  const walk = (suite) => [
    ...(suite.specs ?? []).flatMap((spec) =>
      spec.tests.map((one) => `${one.projectName}|${spec.file}|${spec.title}`),
    ),
    ...(suite.suites ?? []).flatMap(walk),
  ];
  return report.suites.flatMap(walk);
};

const projectOf = (identity) => identity.split("|")[0];
const fileOf = (identity) => identity.split("|")[1];
const titleOf = (identity) => identity.split("|").slice(2).join("|");
let listings;
function allListings() {
  if (listings) return listings;
  const answerOf = (shard) => {
    const answer = listed(shard);
    assert.equal(answer.run.status, 0, `${shard}: ${answer.run.stderr}`);
    return answer.report;
  };
  const perShard = Object.fromEntries(Object.keys(SHARDS).map((name) => [name, answerOf(name)]));
  listings = { whole: answerOf(), perShard };
  return listings;
}
const setsOf = (perShard) =>
  Object.fromEntries(Object.entries(perShard).map(([name, report]) => [name, new Set(identities(report))]));

test("every test runs in exactly one shard, and the shared projects where the shard table says", () => {
  const shards = Object.keys(SHARDS);
  assert.ok(shards.length > 1, "the shard table names fewer than two shards");
  const { whole, perShard } = allListings();
  const listedBy = setsOf(perShard);
  const all = identities(whole);
  assert.ok(all.length > 0, "the unsharded run lists no test");
  // A project the config defines (the visual ones exist only where baselines are made) must list a test in its shard,
  // so a title filter that matches nothing cannot pass in silence.
  const defined = new Set(whole.config.projects.map((project) => project.name));
  for (const [shard, projects] of Object.entries(SHARDS)) {
    for (const project of projects.filter((name) => defined.has(name))) {
      const lists = [...listedBy[shard]].some((identity) => projectOf(identity) === project);
      assert.ok(lists, `${shard}: the ${project} project lists no test`);
    }
  }
  for (const identity of all.filter((one) => !SHARED.includes(projectOf(one)))) {
    const holders = shards.filter((name) => listedBy[name].has(identity));
    assert.equal(holders.length, 1, `${identity} runs in ${holders.length} shard(s)`);
  }
  for (const identity of all.filter((one) => projectOf(one) === "journey")) {
    for (const name of shards) assert.ok(listedBy[name].has(identity), `${name} lacks ${identity}`);
  }
  const known = new Set(all);
  for (const name of shards) {
    for (const identity of listedBy[name])
      assert.ok(known.has(identity) || projectOf(identity) === "seed", `${name} lists unknown ${identity}`);
  }
});

test("a shard without the founder's specs seeds their state, and only such a shard does", () => {
  const { whole, perShard } = allListings();
  assert.ok(!identities(whole).some((one) => projectOf(one) === "seed"), "the whole run seeds");
  for (const [name, projects] of Object.entries(SHARDS)) {
    const listedProjects = new Set(identities(perShard[name]).map(projectOf));
    assert.equal(listedProjects.has("seed"), !projects.includes("founder"), name);
    assert.equal(listedProjects.has("founder"), projects.includes("founder"), name);
  }
});

test("every shard with the founder's or a journey's specs scans for secrets and for telemetry", () => {
  const { perShard } = allListings();
  const checked = Object.entries(SHARDS).filter(([, projects]) =>
    projects.some((project) => ["founder", "ux"].includes(project) || project.startsWith("journeys-")),
  );
  assert.ok(checked.length >= 4);
  for (const [name] of checked) {
    const tests = identities(perShard[name]);
    assert.ok(
      tests.some((one) => projectOf(one) === "telemetry"),
      `${name}: no telemetry check`,
    );
    // The publish journey's own scan does not see the specs that run after it, so it does not stand in for this one.
    assert.ok(
      tests.some((one) => projectOf(one) === "secret-scan"),
      `${name}: no secret scan`,
    );
  }
});

// Every project a project runs after, directly or through others, as one shard's listing resolves them.
function before(report, name) {
  const projects = new Map(
    report.config.filteredProjects.map((project) => [project.name, project.dependencies]),
  );
  const found = new Set();
  const visit = (one) => {
    for (const next of projects.get(one) ?? []) {
      if (found.has(next)) continue;
      found.add(next);
      visit(next);
    }
  };
  visit(name);
  return found;
}

test("in every shard the scans run after every other project of the shard", () => {
  const { perShard } = allListings();
  for (const [shard, report] of Object.entries(perShard)) {
    const listedProjects = [...new Set(identities(report).map(projectOf))];
    for (const [scan, later] of [
      ["telemetry", ["telemetry"]],
      ["secret-scan", ["secret-scan", "telemetry"]],
    ]) {
      if (!listedProjects.includes(scan)) continue;
      const reached = before(report, scan);
      const missed = listedProjects.filter(
        (name) => ![...later, "seed"].includes(name) && !reached.has(name),
      );
      assert.deepEqual(missed, [], `${shard}: ${scan} can run before these`);
    }
  }
});

test("every spec file is in exactly one project, the seed and the scan in their own", () => {
  const { whole, perShard } = allListings();
  const listedTests = [whole, ...Object.values(perShard)].flatMap(identities);
  const files = readdirSync(join(root, "e2e/specs")).filter((name) => name.endsWith(".spec.ts"));
  const projectsOf = (file) =>
    [...new Set(listedTests.filter((one) => fileOf(one) === file).map(projectOf))].sort();
  // A new journey spec is named by no project until the config says where it runs.
  // Each of these runs on a stack of its own, only when the run asks for it.
  const apart = ["restore-drill.spec.ts", "no-mail-invite.spec.ts"];
  for (const file of files.filter((name) => !apart.includes(name))) {
    const projects = projectsOf(file);
    if (IN_PARTS[file]) assert.deepEqual(projects, IN_PARTS[file], file);
    else assert.equal(projects.length, 1, `${file} is in ${projects.length} projects: ${projects}`);
  }
  for (const [file, project] of Object.entries(OWN_PROJECT)) {
    assert.deepEqual(projectsOf(file), [project], file);
  }
  const config = readFileSync(join(root, "e2e/playwright.config.ts"), "utf8");
  for (const file of files.filter((name) => name.endsWith("-journey.spec.ts"))) {
    assert.ok(config.includes(`"${file}"`), `${file} is not named by the config`);
  }
});

test("the run with no mail holds its own journey and nothing else", () => {
  const { run, report } = listed(undefined, false, undefined, ["--project", "no-mail"]);
  assert.equal(run.status, 0, `${run.stdout}${run.stderr}`);
  assert.deepEqual([...new Set(identities(report).map(fileOf))], ["no-mail-invite.spec.ts"]);
});

// Every test a spec file holds, listed with no project and so no title filter.
function testsOfFile(file) {
  const folder = mkdtempSync(join(tmpdir(), "listing-"));
  try {
    const config = join(folder, "playwright.config.mjs");
    const testDir = join(root, "e2e/specs");
    writeFileSync(config, `export default ${JSON.stringify({ testDir, testMatch: file })};\n`);
    const { run, report } = listed(undefined, false, config);
    assert.equal(run.status, 0, `${file}: ${run.stdout}${run.stderr}`);
    return identities(report).map(titleOf).sort();
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

test("the parts of a spec run each of its tests exactly once", () => {
  const whole = identities(allListings().whole);
  for (const file of Object.keys(IN_PARTS)) {
    const all = testsOfFile(file);
    assert.ok(all.length > 0, `${file} holds no test`);
    const run = whole.filter((one) => fileOf(one) === file).map(titleOf);
    const times = (title) => run.filter((one) => one === title).length;
    const wrong = all.filter((title) => times(title) !== all.filter((one) => one === title).length);
    assert.deepEqual(wrong, [], `${file}: not run exactly once`);
    assert.equal(run.length, all.length, file);
  }
});

test("in every shard each project after the first journey runs after the founder's specs or the seed", () => {
  const { perShard } = allListings();
  for (const [shard, report] of Object.entries(perShard)) {
    const projects = new Map(
      report.config.filteredProjects.map((project) => [project.name, project.dependencies]),
    );
    const reaches = (name, seen = new Set()) => {
      if (seen.has(name)) return false;
      seen.add(name);
      return (projects.get(name) ?? []).some(
        (next) => next === "founder" || next === "seed" || reaches(next, seen),
      );
    };
    for (const name of projects.keys()) {
      if (["journey", "founder", "seed"].includes(name)) continue;
      assert.ok(reaches(name), `${shard}: the ${name} project does not run after the founder's state`);
    }
  }
});

test("a shard stops after ten failed tests on CI, a picture shard and a local run have no limit", () => {
  assert.equal(listed("founder", true).report.config.maxFailures, 10);
  assert.equal(listed("founder", false).report.config.maxFailures, 0);
  assert.equal(listed("visual-ar-390", true).report.config.maxFailures, 0);
});

// The weekly run in the two other engines: the main journeys and what they need first, no pictures and no scans.
test("a run in another browser lists the main journeys only, and needs a shard and a served browser", () => {
  const other = { SHOUTORY_E2E_BROWSER: "firefox", SHOUTORY_E2E_BROWSER_WS: "ws://127.0.0.1:3123/" };
  for (const shard of ["journeys-a", "journeys-b"]) {
    const { report } = listedWith(shard, other);
    const names = report.config.filteredProjects.map((project) => project.name);
    assert.deepEqual(names.sort(), [shard, "journey", "seed"].sort());
  }
  for (const [shard, env, said] of [
    [undefined, other, /SHOUTORY_E2E_SHARD/],
    ["journeys-a", { SHOUTORY_E2E_BROWSER: "firefox" }, /SHOUTORY_E2E_BROWSER_WS/],
    ["journeys-a", { ...other, SHOUTORY_E2E_BROWSER: "opera" }, /firefox or webkit/],
  ]) {
    const { run } = listedWith(shard, env);
    assert.notEqual(run.status, 0);
    assert.match(run.stderr, said);
  }
});

function listedWith(shard, extra) {
  Object.assign(process.env, extra);
  try {
    return listed(shard);
  } finally {
    for (const name of Object.keys(extra)) delete process.env[name];
  }
}

test("an unknown shard name stops the run instead of running nothing", () => {
  const { run } = listed("no-such-shard");
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /SHOUTORY_E2E_SHARD/);
});
