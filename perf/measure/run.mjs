// The measurement run, started by `.github/workflows/measure.yml` and never by the check command:
//
//   node perf/measure/run.mjs <smoke|full> <output folder>
//
// It builds the production image stack of the e2e job, then runs the phases in order, each with its own deadline: a phase
// over its deadline ends, is marked incomplete and is not retried. Every raw file goes to the output folder, and
// `summary.json` is written last. A phase that fails is recorded as failed and the run goes on to the next one.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, statfsSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { IMAGES } from "../../scripts/verify.mjs";
import { POSTS, seedOne, TABLES } from "../all-clients-seed.mjs";
import {
  APP_URL,
  assertAlone,
  call,
  containerOf,
  createWorkspaces,
  docker,
  machine,
  refillBuckets,
  registerFounder,
  session,
} from "../baseline/api-latency.mjs";
import { startStackFor } from "../queue-load.mjs";
import { measureRoutes, openPortal, ROUTES } from "./api.mjs";
import { breakpointRow, k6Args, runScenario, SCENARIOS } from "./k6.mjs";
import { diff, overlaySql, resetStatements, snapshot, startSampler, topStatements } from "./observe.mjs";
import { createRun, exitCode, guarded, markSkipped, phase, phaseAfter } from "./phases.mjs";
import { growTo, MEDIA_PER_WORKSPACE, POSTS_PER_WORKSPACE, STEPS, seedMedia } from "./seed.mjs";
import { buildSummary, firstSaturated, readPrevious } from "./summary.mjs";
import { judgeWeb, measureScreens } from "./web.mjs";

// Minutes each phase may take; k6 is per scenario. A smoke run only proves the workflow, so its limits are short.
// The approval measurement starts its own stack, schedules posts ten minutes ahead and waits for them to be sent, so
// even a smoke run needs the stack start plus about fifteen minutes.
const FULL_MINUTES = { setup: 25, api: 25, web: 35, volume: 60, k6: 15, profile: 20, approval: 30 };
const SMOKE_MINUTES = { setup: 15, api: 5, web: 10, volume: 10, k6: 3, profile: 0, approval: 30 };
const TEARDOWN_MINUTES = 5;
const SCALES = {
  smoke: {
    reads: 20,
    posts: 20,
    steps: [],
    stage: "10s",
    rates: [1, 2, 4],
    screens: 4,
    runs: 1,
    minutes: SMOKE_MINUTES,
  },
  full: {
    minutes: FULL_MINUTES,
    reads: 200,
    posts: POSTS,
    steps: STEPS,
    stage: "60s",
    rates: [5, 10, 20, 40, 80, 160],
    screens: Infinity,
    runs: 3,
  },
};
// What this run does not do, each with its reason: the first is the profile phase.
const NOT_RUN = [
  ["profile pass", "deferred: the stack cannot start the app with the profiler options yet"],
  ["k6 browsing, two instances", "deferred: the stack runs one app instance"],
  ["k6 publishing, two instances", "deferred: the stack runs one app instance"],
];
const CLAIM_LAG_STOP_S = 60;
const SLIM_SOURCES = 20;
const SHARES = { database: 200, app: 200 };
const PREVIOUS_SUMMARY = "docs/perf/summary.json";

const log = (line) => process.stderr.write(`${line}\n`);
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
// The PostgreSQL driver is the one the db package pins; the root package does not list it.
const DRIVER = "pg";
const { Client } = createRequire(new URL("../../packages/db/package.json", import.meta.url))(DRIVER);

const freeGiB = (path) => {
  const stat = statfsSync(path);
  return Math.round((stat.bavail * stat.bsize) / 2 ** 30);
};

// Snapshots, a per-second sampler and a statement reset around one piece of work; the diff and the sample go to a file.
async function observed(run, world, name, work) {
  await resetStatements(world.watch);
  const before = await snapshot(world.watch);
  const sampler = startSampler(world.watch);
  try {
    return await work();
  } finally {
    const sampled = await sampler.stop();
    const after = await snapshot(world.watch);
    const statements = await topStatements(world.watch);
    run.statements.push(...statements.map((one) => ({ ...one, phase: name })));
    run.write(`db-${name}.json`, {
      changes: diff(before, after),
      sampled,
      statements,
      disk: `${run.freeGiB(run.disk)} GiB free`,
    });
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Setup: the stack, the database overlay, the pinned cores, the accounts and the 500 seeded workspaces.

const connect = async (world, password) => {
  const client = new Client({ host: world.databaseHost, user: "postgres", password, database: "shoutory" });
  await client.connect();
  return client;
};

async function waitFor(check, what, seconds = 120) {
  for (let left = seconds; left > 0; left -= 2) {
    if (await check().catch(() => false)) return;
    await sleep(2000);
  }
  throw new Error(`${what} did not come up in ${seconds} s`);
}

async function applyOverlay(world, password) {
  const admin = await connect(world, password);
  for (const sql of overlaySql()) await admin.query(sql);
  await admin.end();
  docker("restart", world.database);
  await waitFor(async () => (await connect(world, password)).end().then(() => true), "the database");
  const again = await connect(world, password);
  await again.query("CREATE EXTENSION IF NOT EXISTS pg_stat_statements");
  await again.end();
  docker("restart", world.app);
  await waitFor(async () => (await fetch(`${APP_URL}/api/v1/workspaces`)).status > 0, "the app");
}

function pinCores(world) {
  const cores = Number(docker("info", "--format", "{{.NCPU}}"));
  if (cores < 4) return `only ${cores} cores: no pinning`;
  docker("update", "--cpuset-cpus", "0-1", world.database);
  docker("update", "--cpuset-cpus", "2-3", world.app);
  return "database on cores 0-1, app on cores 2-3";
}

async function seedBase(run, world) {
  await world.client.query(
    TABLES.map((table) => `ALTER TABLE app.${table} SET (autovacuum_enabled = false);`).join("\n"),
  );
  const ids = (await world.client.query("SELECT id FROM app.workspaces ORDER BY id")).rows.map(
    (one) => one.id,
  );
  await world.client.query(ids.map((id) => seedOne(id, run.scale.posts)).join("\n"));
  await world.client.query("ANALYZE");
  return ids;
}

// The founder reaches exactly 500 workspaces, the most one person's access can resolve, so the workspaces that only
// serve the volume and load phases belong to a second person and the founder's reads stay valid.
async function helperPerson() {
  const founder = session.cookies;
  try {
    await registerFounder("measure helper");
    return session.cookies;
  } finally {
    session.cookies = founder;
  }
}

async function setup(run, world) {
  const selftest = spawnSync(process.execPath, ["--test", "perf/measure/web.selftest.mjs"], {
    encoding: "utf8",
  });
  world.selftest = selftest.status === 0;
  run.write("selftest.json", {
    passed: world.selftest,
    output: `${selftest.stdout}${selftest.stderr}`.slice(-2000),
  });
  assertAlone();
  const { files, stack } = await startStackFor(world.stackModule, world.simulatorModule);
  Object.assign(world, { files, stack });
  world.app = containerOf(stack.project, "shoutory");
  world.database = containerOf(stack.project, "postgres");
  world.databaseHost = docker(
    "inspect",
    "-f",
    "{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}",
    world.database,
  );
  const { SHOUTORY_POSTGRES_PASSWORD: password } = process.env;
  await applyOverlay(world, password);
  run.pinning = pinCores(world);
  world.client = await connect(world, password);
  world.watch = await connect(world, password);

  const founder = await registerFounder("measure owner");
  world.signIn = founder.signIn;
  // Once an instance has an admin, a new address may sign up only when invited or when the instance setting is on; the
  // helper person and the web phase's account sign up without an invitation. The route that sets it needs a step-up.
  await world.client.query(
    "INSERT INTO app.instance_settings (key, value) VALUES ('signup_enabled', 'true'::jsonb) ON CONFLICT DO NOTHING",
  );
  world.refill = refillBuckets(world.database);
  const org = (await call("POST", "/api/v1/organizations", { name: "perf org 1", type: "agency" })).json.data;
  const first = (
    await call("POST", "/api/v1/workspaces", {
      organization_id: org.id,
      name: "perf first",
      default_tz: "UTC",
    })
  ).json.data.id;
  await createWorkspaces(org, world.refill);
  Object.assign(world, { organization: org.id, workspace: first });
  world.sources = await seedBase(run, world);
  world.helper = await helperPerson();
  log(`setup done: ${world.sources.length} workspaces seeded; ${run.pinning}`);
}

// ---------------------------------------------------------------------------------------------------------------------
// The API reads at 500 workspaces, and again after each volume step.

async function portalCookie(world) {
  const person = `perf-client-${Date.now()}@e2e.test`;
  const base = `/api/v1/workspaces/${world.workspace}/portal`;
  const contact = (
    await call("POST", `${base}/contacts`, { email: person, display_name: "Perf Client", locale: "en" })
  ).json.data.id;
  await call("POST", `${base}/grants`, { contact_id: contact, scope: "workspace_review_scope" });
  const { waitForLink } = await import("../../e2e/support/mail.ts");
  const link = await waitForLink({ to: person, path: "/review" });
  return openPortal({ call, link });
}

// A smoke run reads each route a few times; a full run keeps each route's own count.
const routesFor = (run) =>
  ROUTES.map((one) => ({ ...one, reads: Math.min(one.reads ?? 200, run.scale.reads) }));

const apiRows = (rows, label) =>
  rows.map((one) => ({
    name: `api ${one.route}${label}`,
    value: one.p95,
    limit: one.limitMs,
    unit: "ms",
    pass: one.pass,
  }));

async function apiPhase(run, world) {
  const ctx = {
    call,
    ids: { organization: world.organization, workspace: world.workspace },
    now: Date.now,
    signIn: world.signIn,
    refill: world.refill,
    portalCookie: await portalCookie(world),
  };
  world.apiContext = ctx;
  const rows = await observed(run, world, "api", () => measureRoutes(ctx, routesFor(run), log));
  run.write("api.json", rows);
  run.rows.push(...apiRows(rows, " (500 workspaces)"));
}

// ---------------------------------------------------------------------------------------------------------------------
// Volume: grow the database from a small source set, re-time the reads at each step.

async function slimSources(world) {
  const as = world.helper;
  const org = (await call("POST", "/api/v1/organizations", { name: "perf sources", type: "agency" }, as)).json
    .data;
  const ids = [];
  for (let number = 0; number < SLIM_SOURCES; number += 1) {
    world.refill();
    const made = { organization_id: org.id, name: `source ${number}`, default_tz: "UTC" };
    ids.push((await call("POST", "/api/v1/workspaces", made, as)).json.data.id);
  }
  const author = (
    await world.client.query("SELECT user_id FROM app.workspace_members WHERE workspace_id = $1 LIMIT 1", [
      ids[0],
    ])
  ).rows[0].user_id;
  await world.client.query(ids.map((id) => seedOne(id, POSTS_PER_WORKSPACE)).join("\n"));
  await world.client.query(ids.map((id) => seedMedia(id, MEDIA_PER_WORKSPACE, author)).join("\n"));
  return ids;
}

async function volumePhase(run, world, { deadline }) {
  const sources = await slimSources(world);
  const steps = [];
  for (const target of run.scale.steps) {
    if (Date.now() > deadline) return { incomplete: `the deadline passed before the ${target} step` };
    const grown = await observed(run, world, `volume-${target}`, () =>
      growTo(world.client, { sources, target }),
    );
    const rows = await measureRoutes(world.apiContext, routesFor(run), log);
    steps.push({ target, grown, rows });
    run.rows.push(...apiRows(rows, ` (${grown.workspaces} workspaces)`));
  }
  run.write("volume.json", steps);
}

// ---------------------------------------------------------------------------------------------------------------------
// Web vitals of every screen, in a real browser, behind the self-test of the measurement itself.

// The spec helpers read through Playwright's Node client, which cannot resolve the app's `.test` name by itself.
async function routeAppName() {
  const { routeAppNameToLoopback } = await import("../../e2e/support/lookup-probe.ts");
  const { APP_HOST } = await import("../../e2e/fixtures/simulators-plan.ts");
  routeAppNameToLoopback(APP_HOST);
}

async function webPhase(run, world, { deadline }) {
  if (!world.selftest)
    throw new Error("the slow-page self-test failed, so the web numbers cannot be trusted");
  const { newAccount, signUp, confirmEmail, signIn, createOrganization, workspaceIdOf } = await import(
    "../../e2e/support/journey.ts"
  );
  const { SCREENS, setPreferences, founderContext } = await import("../../e2e/support/screens.ts");
  const { plantedFlags, APP_ORIGIN } = await import("../../e2e/support/stack.ts");
  const { simulatorBrowserArgs } = await import("../../e2e/fixtures/simulators.ts");
  const { waitForLink } = await import("../../e2e/support/mail.ts");
  const { chromium } = await import("@playwright/test");
  await routeAppName();
  const options = {
    baseURL: APP_ORIGIN,
    ignoreHTTPSErrors: true,
    extraHTTPHeaders: { "x-forwarded-for": "198.51.100.88" },
  };
  const launchOptions = { args: simulatorBrowserArgs() };
  const browser = await chromium.launch(launchOptions);
  let context;
  let storageState;
  // A browser left open by a failed sign-up would keep this process alive after the run.
  try {
    const owner = await browser.newContext(options);
    const page = await owner.newPage();
    const account = newAccount("measure");
    await signUp(page, account);
    await confirmEmail(page, await waitForLink({ to: account.email, path: "/auth/verify" }));
    await signIn(page, account);
    await createOrganization(page, { organization: "Measure organization", workspace: "Measure workspace" });
    context = await founderContext(page, workspaceIdOf(page.url()), plantedFlags().defaultOn.key);
    storageState = await owner.storageState();
  } finally {
    await browser.close();
  }
  return measureWeb(run, {
    SCREENS,
    setPreferences,
    context,
    storageState,
    options,
    launchOptions,
    deadline,
  });
}

async function measureWeb(
  run,
  { SCREENS, setPreferences, context, storageState, options, launchOptions, deadline },
) {
  const screens = SCREENS.filter((one) => one.id !== "mfa").slice(0, run.scale.screens);
  const measured = await measureScreens({
    screens,
    runs: run.scale.runs,
    launchOptions,
    deadline,
    log,
    contextFor: (screen) => ({
      ...options,
      storageState: screen.audience === "founder" ? storageState : { cookies: [], origins: [] },
    }),
    open: async (screen, opened, locale) => {
      await setPreferences(opened, locale, "light");
      await screen.open(opened, context);
    },
  });
  run.write("web.json", { ...measured, screensSkipped: ["mfa: needs a password step first"] });
  for (const vital of ["lcp", "inp", "cls"]) {
    const worst = measured.rows
      .filter((one) => typeof one[vital] === "number")
      .sort((a, b) => b[vital] - a[vital])[0];
    const row = judgeWeb(worst ?? {}).find((one) => one.name === vital);
    run.rows.push({
      ...row,
      name: `web ${vital} worst screen${worst ? ` (${worst.screen} ${worst.viewport} ${worst.locale})` : ""}`,
    });
  }
  return measured.incomplete ? { incomplete: measured.incomplete } : undefined;
}

// ---------------------------------------------------------------------------------------------------------------------
// k6: each scenario ramps until it breaks or its time ends; the side sampler stops a queue-bound one on claim lag.

async function claimLagSeconds(client) {
  const found = await client.query(
    "SELECT coalesce(extract(epoch FROM now() - min(next_attempt_at)), 0)::float8 AS lag FROM app.operations WHERE state = 'pending' AND next_attempt_at <= now()",
  );
  return found.rows[0].lag;
}

function sampleContainers(world, samples, began) {
  const timer = setInterval(() => {
    for (const [name, id] of [
      ["database", world.database],
      ["app", world.app],
    ]) {
      const ran = spawnSync("docker", ["stats", "--no-stream", "--format", "{{.CPUPerc}}", id], {
        encoding: "utf8",
      });
      if (ran.status === 0)
        samples.push({
          second: Math.round((Date.now() - began) / 1000),
          name,
          cpuPercent: Number.parseFloat(ran.stdout),
        });
    }
  }, 5000);
  return () => clearInterval(timer);
}

async function connectedTargets(world) {
  const { simulators } = await import("../../e2e/fixtures/simulators.ts");
  const token = simulators().discordWebhook.split("/").at(-1);
  const as = world.helper;
  const org = (await call("POST", "/api/v1/organizations", { name: "perf load", type: "agency" }, as)).json
    .data;
  const targets = [];
  for (let number = 0; number < SLIM_SOURCES; number += 1) {
    world.refill();
    await world.client.query(
      "DELETE FROM app.rate_buckets WHERE scope IN ('tenant_create', 'connect_start', 'connect_callback')",
    );
    const made = { organization_id: org.id, name: `load ${number}`, default_tz: "UTC" };
    const workspace = (await call("POST", "/api/v1/workspaces", made, as)).json.data.id;
    const secret = `https://discord.com/api/webhooks/9${String(number + 1).padStart(17, "0")}/${token}`;
    const connected = await call(
      "POST",
      `/api/v1/workspaces/${workspace}/connect/discord/secret`,
      { secret },
      as,
    );
    targets.push({ workspace, channel: connected.json.data.channel_id });
  }
  return targets;
}

async function k6Phase(run, world, { deadline }) {
  const { APP_ORIGIN } = await import("../../e2e/support/stack.ts");
  const work = join(run.out, "k6-work");
  const results = join(run.out, "k6");
  mkdirSync(work, { recursive: true });
  mkdirSync(results, { recursive: true });
  writeFileSync(
    join(work, "targets.json"),
    JSON.stringify({ cookies: [world.helper], targets: await connectedTargets(world) }),
  );
  // The targets file holds the session cookie, so it never reaches the uploaded files.
  try {
    return await k6Scenarios(run, world, { deadline, origin: APP_ORIGIN, work, results });
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

async function k6Scenarios(run, world, { deadline, origin, work, results }) {
  const stages = run.scale.rates.map((target) => ({ duration: run.scale.stage, target }));
  run.constrained = "the load generator is not pinned and shares the cores of the app";
  const skipped = [];
  for (const scenario of SCENARIOS) {
    if (scenario.reason) {
      skipped.push({ scenario: scenario.name, reason: scenario.reason });
      run.rows.push({ name: `k6 ${scenario.name} breakpoint`, value: null, notRun: scenario.reason });
      continue;
    }
    if (Date.now() > deadline) return { incomplete: `the deadline passed before ${scenario.name}` };
    const name = `measure-k6-${scenario.name}`;
    const samples = [];
    const began = Date.now();
    const stopSampling = sampleContainers(world, samples, began);
    try {
      const result = await observed(run, world, `k6-${scenario.name}`, () =>
        runScenario({
          name,
          log,
          args: k6Args({
            image: IMAGES.k6,
            scenario: scenario.name,
            stages,
            baseUrl: APP_URL.replace("localhost", "127.0.0.1"),
            origin,
            workDir: resolve(work),
            outDir: resolve(results),
            scriptDir: resolve("perf/measure/k6"),
            name,
            user: process.getuid ? `${process.getuid()}:${process.getgid()}` : undefined,
          }),
          outputFile: join(run.out, `k6-${scenario.name}.log`),
          read: () => JSON.parse(readFileSync(join(results, `${scenario.name}.json`), "utf8")),
          shouldStop: async () =>
            scenario.name !== "browsing" && (await claimLagSeconds(world.watch)) > CLAIM_LAG_STOP_S,
        }),
      );
      const saturated = firstSaturated(samples, SHARES);
      run.bottleneck ??= saturated?.name ?? null;
      run.breakpoints[scenario.name] = {
        ...result.breakpoint,
        generatorCpuMax: result.generatorCpuMax,
        invalid: result.invalid,
        saturated,
      };
      run.rows.push(breakpointRow(scenario.name, run.breakpoints[scenario.name]));
      run.write(`k6-${scenario.name}.json`, { ...result, containerCpu: samples });
    } finally {
      stopSampling();
    }
  }
  run.breakpoints.skipped = skipped;
}

// ---------------------------------------------------------------------------------------------------------------------

// What the stack's containers said, kept before the stack is removed so a failed phase can be read afterwards. The
// database writes its own log to a file in its data folder, so that file is read from inside the container.
function saveStackLogs(run, world) {
  const inStack = (args) => world.stackModule.composeInStack(args, true);
  const parts = [
    ["containers", inStack(["ps", "--all"])],
    ["compose logs", inStack(["logs", "--no-color", "--timestamps", "--tail", "400"])],
    ["database log file", inStack(["exec", "-T", "postgres", "sh", "-c", "tail -n 400 $PGDATA/log/*"])],
  ];
  mkdirSync(join(run.out, "logs"), { recursive: true });
  const text = parts
    .map(([title, one]) => `== ${title} (exit ${one.status})\n${one.stdout}${one.stderr}`)
    .join("\n");
  writeFileSync(join(run.out, "logs", "stack.log"), text);
}

const unhealthy = (run) => run.phases.some((one) => one.status === "failed" || one.status === "incomplete");

// A connection to a database that no longer answers never finishes closing, and the run must not wait for it.
const closing = (client) => Promise.race([client?.end().catch(() => undefined), sleep(10_000)]);

// The phases that need the stack, in order; the stack and its connections are closed whatever happens.
async function withStack(run) {
  const world = {};
  const environment = { ...process.env };
  try {
    world.stackModule = await import("../../e2e/support/stack.ts");
    world.simulatorModule = await import("../../e2e/fixtures/simulators.ts");
    const minutes = run.scale.minutes;
    await phase(run, "setup", minutes.setup, () => setup(run, world));
    const measuring = [
      ["api", minutes.api, () => apiPhase(run, world)],
      ["web", minutes.web, (limits) => webPhase(run, world, limits)],
      ["volume", minutes.volume, (limits) => volumePhase(run, world, limits)],
      ["k6", minutes.k6 * SCENARIOS.length, (limits) => k6Phase(run, world, limits)],
    ];
    for (const [name, minutes, work] of measuring) {
      await phaseAfter(run, "setup", name, minutes, work);
    }
    for (const [name, reason] of NOT_RUN) {
      run.rows.push({ name, value: null, notRun: reason });
    }
    markSkipped(run, "profile", minutes.profile, NOT_RUN[0][1]);
  } finally {
    if (world.stack && unhealthy(run)) saveStackLogs(run, world);
    await Promise.all([world.client, world.watch].map((client) => closing(client)));
    world.stack?.down();
    if (world.files) world.simulatorModule?.removeSimulatorFiles(world.files);
    // The stack's addresses and passwords were copied into this process; the approval child starts its own stack.
    for (const name of Object.keys(process.env)) if (!(name in environment)) delete process.env[name];
    Object.assign(process.env, environment);
  }
}

// The approval measurement starts a stack of its own, so it runs after this one is gone.
function approvalPhase(run, { deadline }) {
  const ran = spawnSync(process.execPath, ["perf/measure-approval.mjs", String(run.scale.reads)], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    timeout: Math.max(1000, deadline - Date.now()),
  });
  if (ran.status !== 0)
    throw new Error(
      `the approval measurement ended with ${ran.status ?? ran.error?.code}: ${ran.stderr.slice(-300)}`,
    );
  run.write("approval.json", JSON.parse(ran.stdout));
}

// Every phase at its limit, the approval child and the teardown: nothing legitimate runs longer.
const wholeRunMinutes = (minutes) =>
  minutes.setup +
  minutes.api +
  minutes.web +
  minutes.volume +
  minutes.k6 * SCENARIOS.length +
  minutes.approval +
  TEARDOWN_MINUTES;

async function main() {
  const [scaleName, out] = process.argv.slice(2);
  const scale = SCALES[scaleName];
  if (!scale || !out) throw new Error("usage: node perf/measure/run.mjs <smoke|full> <output folder>");
  mkdirSync(out, { recursive: true });
  const previous = readPrevious(PREVIOUS_SUMMARY);
  const run = createRun({
    scale,
    out,
    disk: existsSync("/mnt") ? "/mnt" : ".",
    freeGiB,
    minutes: wholeRunMinutes(scale.minutes) - TEARDOWN_MINUTES,
    build: (one) =>
      buildSummary({
        rows: one.rows,
        phases: one.phases,
        breakpoints: one.breakpoints,
        bottleneck: one.bottleneck,
        constrained: one.constrained,
        statements: one.statements.slice(0, 20),
        previous,
        machine: { ...machine(), pinning: one.pinning ?? null, scale: scaleName },
      }),
  });
  // Whatever keeps this process alive (a browser, a connection, a child), the run ends by its own limit.
  const watchdog = setTimeout(() => {
    run.failed = "the run did not end within its limit";
    run.flush();
    process.exit(1);
  }, wholeRunMinutes(scale.minutes) * 60_000).unref();
  await guarded(run, async () => {
    await withStack(run);
    await phaseAfter(run, "setup", "approval", scale.minutes.approval, (limits) =>
      approvalPhase(run, limits),
    );
  }).catch((error) => log(`the run failed: ${error.message}`));
  clearTimeout(watchdog);
  process.exit(exitCode(run));
}

await main();
