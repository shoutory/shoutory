// The measurement run, started by `.github/workflows/measure.yml` and never by the check command:
//
//   SUITE=<capacity|pages|guarantees|soak|scale|stress-a|stress-b|stress-c|stress-d|stress-e|stress-f> node perf/measure/run.mjs <smoke|full> <output folder>
//
// SUITE picks the phases (capacity by default); the pages suite times every screen, or with PAGES_SHARD (`en-390` and the
// like) one language at one width, and fails when it did not reach them all. The guarantees suite runs the API and the worker as two services and reads
// RECOVERY_RATE, the whole number of sessions a second the recovery phase starts from: it halves that until a 30 s hold stays
// within the limits, then holds the rate it found while the worker is killed and the database restarted.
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
  memoryMiB,
  refillBuckets,
  registerFounder,
  registerPerson,
  session,
} from "../baseline/api-latency.mjs";
import { DAY_MS, plantStatements } from "../calendar-kit.mjs";
import { burstWork, prepareBurst, startStackFor } from "../queue-load.mjs";
import { measureRoutes, openPortal, ROUTES } from "./api.mjs";
import { takeAudit, within } from "./audit.mjs";
import { startCpuSamples } from "./cpu-samples.mjs";
import { commitWaitRows, slowestPlans } from "./database-log.mjs";
import {
  breakpointRow,
  k6Args,
  maxVusFor,
  mixedBreakpointOf,
  mixedPlan,
  mixedRows,
  mixedUsers,
  RUNNABLE,
  runScenario,
  SCENARIOS,
  scenarioRows,
  stagesFor,
  uploadSizesRow,
  writeBurstPlan,
  writeBurstRows,
} from "./k6.mjs";
import { neighbourPhase } from "./neighbour.mjs";
import {
  boundedServiceLog,
  logOrRefusal,
  observed,
  overlaySql,
  recordLoss,
  stackSecrets,
} from "./observe.mjs";
import { notReached, notReachedRows, passwordStep, shardOf } from "./pages.mjs";
import {
  createRun,
  exitCode,
  guarded,
  markSkipped,
  phase,
  phaseAfter,
  SUITE_MINUTES,
  TEARDOWN_MINUTES,
  wholeMinutes,
} from "./phases.mjs";
import {
  checkSignIn,
  growTo,
  loadPeople,
  MEDIA_PER_WORKSPACE,
  POSTS_PER_WORKSPACE,
  passwordHash,
  SIGN_IN_USERS,
  STEPS,
  seedMedia,
  signInBucketSize,
  signInSeed,
} from "./seed.mjs";
import { chooseSoakRate, soakPhase } from "./soak.mjs";
import { ALL_STEPS, seedStreamWorld, streamsPhase } from "./streams.mjs";
import {
  contentionPhase,
  figuresPhase,
  lostProcessPhase,
  streamRestartPhase,
  twoCopiesPhase,
} from "./stress-cases.mjs";
import { heldPoolsPhase, mailDownPhase, networkFaultPhase, storageLostPhase } from "./stress-cases-b.mjs";
import {
  floodPhase,
  killedApiPhase,
  limitsPhase,
  manyUsersPhase,
  slowClientsPhase,
  spikePhase,
} from "./stress-cases-c.mjs";
import { backlogPhase, longReadsPhase, purgePhase } from "./stress-cases-d.mjs";
import { disksFullPhase, largeUploadsPhase } from "./stress-cases-e.mjs";
import {
  endsWorkerPhase,
  hangingReceiverPhase,
  heldCommitPhase,
  lineOrderPhase,
  longRefusalPhase,
  lostNamePhase,
  openTransactionPhase,
} from "./stress-cases-f.mjs";
import { logOf, publicName, publishEveryMs, untilDeadline } from "./stress-world.mjs";
import { buildSummary, firstSaturated, readPrevious } from "./summary.mjs";
import { burstPhase, control, faultPhase, recoveryPhase, secondNetwork } from "./trouble.mjs";
import { measureScreens, webRows } from "./web.mjs";
import { LARGE_POSTS, largeRows, measureLarge, plantTarget, topUpCount } from "./web-large.mjs";
import { WRITES_SQL } from "./write-notes.mjs";
import { writesPhase } from "./writes.mjs";

// The capacity suite's sizes: `ramp` is the stage length and the first and last rate of each scenario alone and of the total
// of the mix. The guarantees suite's `guarantees` is the size of the burst and the times of the disturbances, in the
// minutes or seconds from the start of their phase; the recovery rate is a workflow input.
const SCALES = {
  smoke: {
    soak: { stageSeconds: 60, stages: 3 },
    streams: { steps: [100], notRunReason: "a smoke run opens 100 streams only" },
    neighbour: { stageSeconds: 60, aloneStages: 1, stages: 2 },
    writeBurst: { rate: 30, seconds: 30 },
    writes: 5,
    reads: 20,
    posts: 20,
    steps: [],
    ramp: { seconds: 10, alone: [1, 4], mixed: [10, 40] },
    screens: 4,
    runs: 1,
    checkUploads: true,
    guarantees: {
      burst: 30,
      recoveryMinutes: 4,
      killAtMinute: 0.5,
      workerDownSeconds: 10,
      restartAtMinute: 1.5,
      leadSeconds: 10,
      faultSeconds: 40,
      tailSeconds: 40,
    },
    stress: { twoSeconds: 60 },
    // A tenth or less of the full run's rows: enough for a burst, a slow page and a purge of more than one batch.
    stressD: {
      future: 10_000,
      burst: 300,
      inOne: 270,
      channels: 5,
      others: 5,
      log: 100_000,
      purge: [5_000, 20_000],
      purgeSeconds: 600,
      // Four purge calls of each table.
      expired: 20_000,
      expiredSeconds: 300,
    },
  },
  full: {
    soak: { stageSeconds: 300, stages: 24 },
    streams: { steps: [100, 500, 1000], notRunReason: null },
    neighbour: { stageSeconds: 300, aloneStages: 1, stages: 2 },
    writeBurst: { rate: 150, seconds: 120 },
    writes: 40,
    reads: 200,
    posts: POSTS,
    steps: STEPS,
    ramp: { seconds: 60, alone: [5, 1280], mixed: [5, 1280] },
    screens: Infinity,
    runs: 3,
    guarantees: {
      burst: 3000,
      recoveryMinutes: 20,
      killAtMinute: 3,
      workerDownSeconds: 30,
      restartAtMinute: 7,
      leadSeconds: 30,
      faultSeconds: 360,
      tailSeconds: 60,
    },
    stress: { twoSeconds: 600 },
    stressD: {
      future: 100_000,
      burst: 3000,
      inOne: 2700,
      channels: 20,
      others: 30,
      log: 1_000_000,
      purge: [100_000, 1_000_000],
      purgeSeconds: 2400,
      expired: 1_000_000,
      expiredSeconds: 2400,
    },
  },
};
const DEFAULT_RECOVERY_RATE = 30;
// What the artifact keeps of each service's log: the newest lines without the access lines, and never more than 4 MB.
const SERVICE_LOG_BOUND = { lines: 20_000, bytes: 4_000_000 };
const SECOND_NETWORK_CHANNELS = 5;
// What this run does not do, each with its reason: the first is the profile phase.
const NOT_RUN = [
  ["profile pass", "deferred: the stack cannot start the app with the profiler options yet"],
  ["k6 browsing, two instances", "deferred: the stack runs one app instance"],
  ["k6 publishing, two instances", "deferred: the stack runs one app instance"],
];
const COMPOSE_SPLIT = "perf/measure/compose.measure.yml";
const COMPOSE_PAIRS = `${COMPOSE_SPLIT},perf/measure/compose.stress.yml`;
const COMPOSE_OF = {
  // The receiver the delivery lag is timed against.
  capacity: "perf/measure/compose.receivers.yml",
  "stress-a": COMPOSE_PAIRS,
  "stress-b": `${COMPOSE_PAIRS},perf/measure/compose.faults.yml`,
  // Two workers, since eight uploads at once take Bluesky's concurrency of four on each.
  "stress-e": `${COMPOSE_PAIRS},perf/measure/compose.limits.yml`,
  // One worker: the fault cases count its senders.
  "stress-f": `${COMPOSE_SPLIT},perf/measure/compose.receivers.yml`,
};
const composeOf = (suite) => COMPOSE_OF[suite] ?? COMPOSE_SPLIT;
// The services that run the app, each with one or more containers.
const APP_SERVICES = ["shoutory", "shoutory2", "worker"];
const SIGN_IN_PASSWORD = "load-signin-password-1";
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

// ---------------------------------------------------------------------------------------------------------------------
// Setup: the stack, the database overlay, the pinned cores, the accounts and the 500 seeded workspaces.

const CONNECT_LIMIT_MS = 30_000;
// Inside the five minutes a run keeps for its end.
const AUDIT_LIMIT_MS = 180_000;

const connect = async (world, password) => {
  const to = { host: world.databaseHost, user: "postgres", password, database: "shoutory" };
  const client = new Client({ ...to, connectionTimeoutMillis: CONNECT_LIMIT_MS });
  recordLoss(client, world.lost);
  await client.connect();
  return client;
};

// Waits until `check` answers true for at most `seconds`, and answers how many tries failed first.
async function waitFor(check, what, seconds = 120) {
  let failed = 0;
  for (let left = seconds; left > 0; left -= 2) {
    if (await check().catch(() => false)) return failed;
    failed += 1;
    await sleep(2000);
  }
  throw new Error(`${what} did not come up in ${seconds} s`);
}

async function applyOverlay(world, password) {
  const admin = await connect(world, password);
  for (const sql of overlaySql(process.env.EXPLAIN === "on")) await admin.query(sql);
  await admin.end();
  docker("restart", world.database);
  await waitFor(async () => (await connect(world, password)).end().then(() => true), "the database");
  const again = await connect(world, password);
  await again.query("CREATE EXTENSION IF NOT EXISTS pg_stat_statements");
  await again.end();
  docker("restart", ...world.processes);
  // A balancer answers 503 itself while no copy is ready.
  await waitFor(async () => (await fetch(`${APP_URL}/api/v1/workspaces`)).status < 500, "the app");
}

function pinCores(world) {
  const cores = Number(docker("info", "--format", "{{.NCPU}}"));
  if (cores < 4) return `only ${cores} cores: no pinning`;
  docker("update", "--cpuset-cpus", "0-1", world.database);
  for (const app of world.processes) docker("update", "--cpuset-cpus", "2-3", app);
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

// The founder reaches exactly 500 workspaces, the most one person's access can resolve, so the workspaces of the load
// phases belong to a second person and the founder's reads stay valid. The volume copies belong to a third person
// (`slimSources`): the copies carry their owner's access, which would take the load person past the 500 an access can
// resolve and refuse it.
async function helperPerson(name = "measure helper") {
  const founder = session.cookies;
  try {
    await registerPerson(name);
    return session.cookies;
  } finally {
    session.cookies = founder;
  }
}

// The suites that time pages first prove that the measurement can see a slow one.
function selfTest(run, world) {
  const selftest = spawnSync(process.execPath, ["--test", "perf/measure/web.selftest.mjs"], {
    encoding: "utf8",
    timeout: 5 * 60_000,
  });
  world.selftest = selftest.status === 0;
  run.write("selftest.json", {
    passed: world.selftest,
    output: `${selftest.stdout}${selftest.stderr}`.slice(-2000),
  });
}

function placeContainers(world, project, split) {
  world.app = containerOf(project, "shoutory");
  if (split) world.worker = containerOf(project, "worker");
  world.services = APP_SERVICES.flatMap((service) =>
    containerOf(project, service)
      .split("\n")
      .filter(Boolean)
      .map((id, at) => [at === 0 ? service : `${service}-${at + 1}`, id]),
  );
  world.processes = world.services.map(([, id]) => id);
  world.database = containerOf(project, "postgres");
  world.databaseHost = docker(
    "inspect",
    "-f",
    "{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}",
    world.database,
  );
}

async function setup(run, world, suite) {
  if (suite === "pages" || suite === "scale") selfTest(run, world);
  assertAlone();
  // The other suites run the API and the worker as two services; capacity and pages keep the one `all` service.
  const split = suite !== "capacity" && suite !== "pages";
  if (suite !== "pages") process.env[world.stackModule.COMPOSE_EXTRA_VARIABLE] = composeOf(suite);
  const { files, stack } = await startStackFor(world.stackModule, world.simulatorModule);
  Object.assign(world, { files, stack });
  const { APP_ORIGIN } = await import("../../e2e/support/stack.ts");
  Object.assign(world, publicName(APP_ORIGIN));
  placeContainers(world, stack.project, split);
  const { SHOUTORY_POSTGRES_PASSWORD: password } = process.env;
  await applyOverlay(world, password);
  run.pinning = pinCores(world);
  world.client = await connect(world, password);
  world.watch = await connect(world, password);

  const founder = await registerFounder("measure owner");
  world.signIn = founder.signIn;
  // A new address may sign up only when invited or when the instance setting is on; the
  // helper person and the web phase's account sign up without an invitation. The route that sets it needs a step-up.
  await world.client.query(
    "INSERT INTO app.instance_settings (key, value) VALUES ('signup_enabled', 'true'::jsonb) ON CONFLICT DO NOTHING",
  );
  world.refill = refillBuckets(world.database);
  if (SUITE_SETUPS[suite]) return SUITE_SETUPS[suite](run, world);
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
  world.targets = await connectedTargets(world);
  log(
    `setup done: ${world.sources.length} workspaces seeded, ${world.targets.length} connected channels; ${run.pinning}`,
  );
}

// The scale suite needs the workspaces and the 201 people of the stream phase; the large workspace is made by its own phase.
async function setupScale(run, world) {
  world.streamWorld = await seedStreamWorld(world, ALL_STEPS.length);
  world.helper = await helperPerson();
  world.neighbourTargets = await connectedTargets(world);
  world.targets = [await largeTarget(world)];
  log(
    `setup done: ${world.streamWorld.workspaces.length} workspaces for the streams, ${world.neighbourTargets.length} small ones and a large one; ${run.pinning}`,
  );
}

// An organization of the leak check: its own person, its own workspace and its own network, so that whatever of it
// shows up elsewhere has leaked.
async function leakOrganizations(world) {
  const [first, second] = [await helperPerson("measure leak x"), await helperPerson("measure leak y")];
  const org = await helperOrganization(world, "leak x", first);
  const number = SLIM_SOURCES + 2;
  const discord = await connectedWorkspace(world, org, "leak x", number, first);
  const [telegram] = await secondNetwork(world, 1, second);
  const commits = { host: "discord.com", method: "POST", path: `/api/webhooks/${webhookId(number)}/` };
  const leak = [
    { name: "x", network: "discord", address: webhookId(number), cookie: first, target: discord, commits },
    { name: "y", network: "telegram", address: telegram.chat, cookie: second, target: telegram },
  ];
  for (const one of leak) one.everyMs = publishEveryMs(one.network);
  return leak;
}

// The stress cases need the load's channels and the two organizations of the leak check, and note every ledger write.
async function setupStress(run, world) {
  world.helper = await helperPerson();
  world.targets = await connectedTargets(world);
  world.leak = await leakOrganizations(world);
  // The link of a mail to an address; the memory a container holds, in MiB.
  world.mail = (await import("../../e2e/support/mail.ts")).waitForLink;
  world.memory = memoryMiB;
  const logsRun = (id) =>
    spawnSync("docker", ["logs", "--timestamps", id], { encoding: "utf8", maxBuffer: 256 << 20 });
  world.logsOf = (id) => logOf(logsRun(id));
  // Both streams of a container's log.
  world.logsOfBoth = (id) => {
    const ran = logsRun(id);
    return `${logOf(ran)}${ran.stderr}`;
  };
  // The app's containers made anew with the stack's own settings and what `env` changes of them.
  world.recreate = (env) => {
    const files = world.stackModule.composeFiles();
    const up = ["up", "-d", "--no-deps", "--wait", "--force-recreate", ...APP_SERVICES];
    const ran = spawnSync("docker", ["compose", "-p", world.stack.project, ...files, ...up], {
      env: { ...world.stack.env, ...env },
      encoding: "utf8",
      timeout: 5 * 60_000,
    });
    if (ran.status !== 0) throw new Error(`recreating the app failed: ${ran.stderr.trim().slice(-400)}`);
  };
  // A further session of the database, by the superuser or by one of the stack's roles.
  world.connect = async (role = "postgres") => {
    const name = role === "postgres" ? "SHOUTORY_POSTGRES_PASSWORD" : "SHOUTORY_DATABASE_PASSWORD_OWNER";
    const client = new Client({
      host: world.databaseHost,
      user: role,
      password: world.stack.env[name],
      database: "shoutory",
    });
    recordLoss(client, world.lost);
    await client.connect();
    return client;
  };
  for (const sql of WRITES_SQL) await world.client.query(sql);
  log(`setup done: ${world.targets.length} connected channels and two more organizations; ${run.pinning}`);
}

// The cases on a large database make workspaces and channels of their own as they go.
async function setupStressD(run, world) {
  await setupStress(run, world);
  const org = await helperOrganization(world, "stress large database");
  world.newWorkspace = (name, number) => connectedWorkspace(world, org, name, number);
  world.newChannel = (workspace, number) => connectedChannel(world, workspace, number);
}

// What each suite but capacity, which seeds its volume, does once the accounts are made.
const SUITE_SETUPS = {
  // The screens answer from what each plants, so the pages need nothing seeded.
  pages: () => undefined,
  guarantees: (run, world) => setupGuarantees(run, world),
  soak: (run, world) => setupSoak(run, world),
  scale: (run, world) => setupScale(run, world),
  "stress-a": (run, world) => setupStress(run, world),
  "stress-b": (run, world) => setupStress(run, world),
  "stress-c": (run, world) => setupStress(run, world),
  "stress-d": (run, world) => setupStressD(run, world),
  "stress-e": (run, world) => setupStressD(run, world),
  "stress-f": (run, world) => setupStressD(run, world),
};

// The soak needs the helper person and the first network's channels, and no second network.
async function setupSoak(run, world) {
  world.helper = await helperPerson();
  world.targets = await connectedTargets(world);
  log(`setup done: ${world.targets.length} connected channels; ${run.pinning}`);
}

// The guarantees suite needs no seeded volume: the helper person, the workspaces of the first network and those of a second.
async function setupGuarantees(run, world) {
  world.helper = await helperPerson();
  world.targets = await connectedTargets(world);
  world.otherTargets = await secondNetwork(world, SECOND_NETWORK_CHANNELS);
  log(
    `setup done: ${world.targets.length} and ${world.otherTargets.length} connected channels; ${run.pinning}`,
  );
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

// The person who writes has a workspace with one connected channel, made as the phase starts.
function writerOf(world) {
  return {
    connect: async () => {
      const cookie = await helperPerson("measure writes");
      const org = await helperOrganization(world, "writes", cookie);
      const target = await connectedWorkspace(world, org, "writes", SLIM_SOURCES + 1, cookie);
      return { cookie, organization: org.id, target };
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// Volume: grow the database from a small source set, re-time the reads at each step.

async function slimSources(world) {
  const as = await helperPerson("measure volume");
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

// A person who signs up, confirms the address and creates an organization and a workspace through the screens, as a user
// does; the answer holds the browser context options, the founder's context and the signed-in storage state.
async function uiAccount(label, then = async () => undefined) {
  const { newAccount, signUp, confirmEmail, signIn, createOrganization, workspaceIdOf } = await import(
    "../../e2e/support/journey.ts"
  );
  const { founderContext } = await import("../../e2e/support/screens.ts");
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
  // A browser left open by a failed sign-up would keep this process alive after the run.
  try {
    const owner = await browser.newContext(options);
    const page = await owner.newPage();
    const account = newAccount(label);
    const answers = [];
    page.on("response", (answer) => {
      if (answer.url().includes("/api/auth/sign-up/email")) answers.push(answer.status());
    });
    await signUp(page, account).catch(async (error) => {
      const shown = await page
        .getByRole("alert")
        .allInnerTexts()
        .catch(() => []);
      throw new Error(
        `the sign-up of ${label} did not finish: the API answered ${answers.join(", ") || "nothing"}, the page shows ${JSON.stringify(shown)} at ${page.url()}: ${String(error.message).split("\n")[0]}`,
      );
    });
    await confirmEmail(page, await waitForLink({ to: account.email, path: "/auth/verify" }));
    await signIn(page, account);
    await createOrganization(page, {
      organization: `${label} organization`,
      workspace: `${label} workspace`,
    });
    const context = await founderContext(page, workspaceIdOf(page.url()), plantedFlags().defaultOn.key);
    const storageState = await owner.storageState();
    await then(page, account);
    return {
      options,
      launchOptions,
      context,
      email: account.email,
      password: account.password,
      storageState,
    };
  } finally {
    await browser.close();
  }
}

async function webPhase(run, world, { deadline }) {
  if (!world.selftest)
    throw new Error("the slow-page self-test failed, so the web numbers cannot be trusted");
  const { SCREENS, setPreferences } = await import("../../e2e/support/screens.ts");
  const account = await uiAccount("measure");
  // The instance's admin is the API founder made in the setup; this
  // account is a second person, so every admin page would answer not found. The admin screens are measured as an admin.
  await world.client.query(
    `INSERT INTO app.instance_admins (user_id, granted_by)
     SELECT u.id, (SELECT user_id FROM app.instance_admins WHERE granted_by IS NULL)
     FROM auth."user" AS u WHERE u.email = $1`,
    [account.email],
  );
  const secondStep = await secondStepOpener(world);
  return measureWeb(run, world, { SCREENS, setPreferences, ...account, secondStep, deadline });
}

// A second person turns the second step on; its screen is then opened behind their password step, on every load.
async function secondStepOpener(world) {
  const { enrolTotp } = await import("../../e2e/support/journey.ts");
  const { APP_ORIGIN: origin } = await import("../../e2e/support/stack.ts");
  const { email, password } = await uiAccount("measure-second-step", enrolTotp);
  return async (page) => {
    // Many loads sign one person in from one address, which the sign-in limit is made to stop.
    world.refill();
    await passwordStep(page, { origin, email, password });
  };
}

const cookieOf = (storageState) => storageState.cookies.map((one) => `${one.name}=${one.value}`).join("; ");

// One workspace holding 10,000 posts: the seed's own mix, then the posts that bring the calendar's range to its cap.
async function seedLarge(world, workspace, cookie) {
  // The seed makes the workspace's channels, so the owner and a channel are read after it, not before.
  await world.client.query(seedOne(workspace, LARGE_POSTS));
  const { rows } = await world.client.query(
    `SELECT m.user_id AS author,
       (SELECT id FROM app.channels WHERE workspace_id = $1 AND connection_state = 'connected' LIMIT 1) AS channel
     FROM app.workspace_members AS m
     JOIN app.roles AS r ON r.id = m.role_id AND r.workspace_id IS NULL AND r.key = 'owner'
     WHERE m.workspace_id = $1 LIMIT 1`,
    [workspace],
  );
  const planter = plantTarget(rows, workspace);
  const inRange = (
    await world.client.query(
      `SELECT count(*)::integer AS count FROM app.post_variants WHERE workspace_id = $1
       AND schedule_state IN ('scheduled', 'needs_approval') AND due_at >= now() AND due_at < now() + interval '62 days'`,
      [workspace],
    )
  ).rows[0].count;
  const count = topUpCount(inRange);
  const plant = { workspace, ...planter, count, from: 1, to: 60, labels: 2 };
  if (count > 0) for (const statement of plantStatements(plant)) await world.client.query(statement);
  await world.client.query("ANALYZE");
  const from = new Date();
  const to = new Date(from.getTime() + 62 * DAY_MS);
  const read = await call(
    "GET",
    `/api/v1/workspaces/${workspace}/calendar?from=${from.toISOString()}&to=${to.toISOString()}`,
    undefined,
    cookie,
  );
  return {
    seededInRange: inRange,
    plantedInRange: count,
    calendarItems: read.json.data.items.length,
    truncated: read.json.data.truncated,
  };
}

async function webLargePhase(run, world, { deadline }) {
  if (!world.selftest)
    throw new Error("the slow-page self-test failed, so the web numbers cannot be trusted");
  const { setPreferences } = await import("../../e2e/support/screens.ts");
  const account = await uiAccount("measure-large");
  const data = await seedLarge(world, account.context.workspace, cookieOf(account.storageState));
  const measured = await measureLarge({
    workspace: account.context.workspace,
    setPreferences,
    options: account.options,
    storageState: account.storageState,
    launchOptions: account.launchOptions,
    runs: run.scale.runs,
    deadline,
    log,
  });
  run.write("web-large.json", { data, ...measured });
  run.rows.push(...largeRows(measured.results));
  return measured.incomplete ? { incomplete: measured.incomplete } : undefined;
}

async function measureWeb(
  run,
  world,
  { SCREENS, setPreferences, context, storageState, options, launchOptions, secondStep, deadline },
) {
  const screens = SCREENS.slice(0, run.scale.screens);
  const shard = shardOf(process.env.PAGES_SHARD || "all");
  // The file and the rows are written whatever ends the measurement, with the screens measured so far.
  const rows = [];
  // Held on the run too: a phase cut at its deadline returns nothing, and the end of the suite still names what is missing.
  world.pages = { screens, rows, shard };
  let measured = { incomplete: null };
  try {
    measured = await measureScreens({
      screens,
      rows,
      ...shard,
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
        if (screen.id === "mfa") await secondStep(opened);
        await screen.open(opened, context);
      },
    });
  } finally {
    run.write("web.json", { ...measured, rows });
    run.rows.push(...webRows(rows));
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

// A workspace of the helper person's with one connected simulator channel; `number` makes the channel's webhook id.
const webhookId = (number) => `9${String(number).padStart(17, "0")}`;

// The limits on making workspaces and connecting channels are lifted, so that setup is not paced by them.
async function liftSetupLimits(world) {
  world.refill();
  await world.client.query(
    "DELETE FROM app.rate_buckets WHERE scope IN ('tenant_create', 'connect_start', 'connect_callback')",
  );
}

async function connectedChannel(world, workspace, number, as = world.helper) {
  const { simulators } = await import("../../e2e/fixtures/simulators.ts");
  const token = simulators().discordWebhook.split("/").at(-1);
  await liftSetupLimits(world);
  const secret = `https://discord.com/api/webhooks/${webhookId(number)}/${token}`;
  const path = `/api/v1/workspaces/${workspace}/connect/discord/secret`;
  return (await call("POST", path, { secret }, as)).json.data.channel_id;
}

async function connectedWorkspace(world, org, name, number, as = world.helper) {
  await liftSetupLimits(world);
  const made = { organization_id: org.id, name, default_tz: "UTC" };
  const workspace = (await call("POST", "/api/v1/workspaces", made, as)).json.data.id;
  return { workspace, channel: await connectedChannel(world, workspace, number, as) };
}

const helperOrganization = async (world, name, as = world.helper) =>
  (await call("POST", "/api/v1/organizations", { name, type: "agency" }, as)).json.data;

async function connectedTargets(world) {
  const org = await helperOrganization(world, "perf load");
  const targets = [];
  for (let number = 0; number < SLIM_SOURCES; number += 1)
    targets.push(await connectedWorkspace(world, org, `load ${number}`, number + 1));
  return targets;
}

// The workspace the neighbour phase puts under load: the seed's 10,000 posts and one connected channel to publish to.
async function largeTarget(world) {
  const org = await helperOrganization(world, "perf large");
  const target = await connectedWorkspace(world, org, "large", SLIM_SOURCES + 1);
  await world.client.query(seedOne(target.workspace, LARGE_POSTS, { policy: false }));
  await world.client.query("ANALYZE");
  return target;
}

// Users made by one insert, not through sign-up, which is limited per address by design. Each sign-in they make leaves a
// session row and an audit row, and the audit log is insert-only, so these rows stay in the database.
async function seedSignInUsers(world) {
  const emails = Array.from({ length: SIGN_IN_USERS }, (_, number) => `load-signin-${number}@e2e.test`);
  await world.client.query(signInSeed(emails, await passwordHash(SIGN_IN_PASSWORD)));
  return { emails, password: SIGN_IN_PASSWORD };
}

// One sign-in as k6 sends it; the answer's status. A forwarded address is sent only when the request has one.
const signInStatus = (origin) => async (one) =>
  (
    await fetch(`${APP_URL}/api/auth/sign-in/email`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin,
        "x-shoutory-client": "web",
        ...(one.forwardedFor ? { "x-forwarded-for": one.forwardedFor } : {}),
      },
      body: one.body,
      signal: AbortSignal.timeout(30_000),
    })
  ).status;

// A work folder for k6 with the people's sessions, the workspaces the load spreads over and the sign-in users, and the
// folder the results go to. The targets file holds session cookies and the sign-in password, so it never reaches the
// uploaded files: it is removed when `body` ends.
async function withK6Work(run, world, body) {
  const { APP_ORIGIN } = await import("../../e2e/support/stack.ts");
  const work = join(run.out, "k6-work");
  const results = join(run.out, "k6");
  mkdirSync(work, { recursive: true });
  mkdirSync(results, { recursive: true });
  if (!world.loginUsers) {
    world.loginUsers = await seedSignInUsers(world);
    await checkSignIn(signInStatus(APP_ORIGIN), world.loginUsers, await signInBucketSize(world.client));
  }
  writeFileSync(
    join(work, "targets.json"),
    JSON.stringify({
      people: (await loadPeople(world, { url: APP_URL, origin: APP_ORIGIN })).map(({ cookie, address }) => ({
        cookie,
        address,
      })),
      targets: world.targets,
      neighbourTargets: world.neighbourTargets ?? [],
      signIn: world.loginUsers,
    }),
  );
  try {
    return await body({ origin: APP_ORIGIN, work, results });
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

const k6Phase = (run, world, { deadline }) =>
  withK6Work(run, world, (where) => k6Scenarios(run, world, { deadline, ...where }));

// One k6 run to its end, to its own abort or until `shouldStop` says stop. The judge reads the result file.
const k6Name = (scenario) => `measure-k6-${scenario}`;

function k6Invoke(run, options) {
  const { origin, work, results, scenario, plan, abort, logFailed, limitedBy, judge, shouldStop } = options;
  const { textTag } = options;
  const name = k6Name(scenario);
  return runScenario({
    name,
    log,
    args: k6Args({
      image: IMAGES.k6,
      scenario,
      plan,
      abort,
      logFailed,
      textTag,
      baseUrl: APP_URL.replace("localhost", "127.0.0.1"),
      origin,
      workDir: resolve(work),
      outDir: resolve(results),
      scriptDir: resolve("perf/measure/k6"),
      name,
      user: process.getuid ? `${process.getuid()}:${process.getgid()}` : undefined,
    }),
    limitedBy,
    judge,
    abort,
    outputFile: join(run.out, `k6-${scenario}.log`),
    read: () => JSON.parse(readFileSync(join(results, `${scenario}.json`), "utf8")),
    shouldStop,
  });
}

// A k6 run of the capacity suite (a scenario alone, or `mixed`) with the container sampler and the database observer
// around it; `plan` and `limitedBy` come from the stages the run was given.
async function k6Run(run, world, { queueBound, ...options }) {
  const { scenario } = options;
  const sampling = startCpuSamples({ containers: { database: world.database, app: world.app } });
  try {
    const result = await observed(run, world, `k6-${scenario}`, () =>
      k6Invoke(run, {
        ...options,
        shouldStop: async () => queueBound && (await claimLagSeconds(world.watch)) > CLAIM_LAG_STOP_S,
      }),
    );
    const samples = await sampling.stop();
    const saturated = firstSaturated(samples, SHARES);
    run.bottleneck ??= saturated?.name ?? null;
    run.breakpoints[scenario] = {
      ...result.breakpoint,
      generatorCpuMax: result.generatorCpuMax,
      invalid: result.invalid,
      saturated,
    };
    run.write(`k6-${scenario}.json`, { ...result, containerCpu: samples });
    return run.breakpoints[scenario];
  } finally {
    await sampling.stop();
  }
}

// Two writes a session at a fixed rate, every commit sending its NOTIFY: the latency of the requests and what the database
// sampler saw waiting while they ran.
async function writeBurstPhase(run, world) {
  const { rate, seconds } = run.scale.writeBurst;
  const result = await observed(run, world, "write-burst", () =>
    world.k6Invoke({ scenario: "writeBurst", plan: writeBurstPlan({ rate, seconds }), abort: false }),
  );
  run.write("k6-writeBurst.json", result);
  run.rows.push(...writeBurstRows({ result, sampled: run.sampled["write-burst"], seconds }));
}

// One scenario's ramp and users, cut where the runner cannot hold them.
function aloneRamp({ seconds, alone }, minutes, name) {
  const usersAt = (rate) => maxVusFor(name, rate);
  const [start, ceiling] = alone;
  const { stages, limitedBy } = stagesFor({ start, ceiling, seconds, minutes, usersAt });
  return { plan: { [name]: { stages, maxVus: usersAt(stages.at(-1).target) } }, limitedBy };
}

// The definer takes a file past `pending_upload` only when what was stored has the size the upload registered.
const UPLOADS_SQL = `SELECT count(*)::int AS made,
    count(*) FILTER (WHERE a.state IN ('uploaded', 'scanning', 'processing', 'ready')
      AND a.byte_size = u.declared_size)::int AS stored
  FROM app.media_assets a JOIN app.media_uploads u ON u.workspace_id = a.workspace_id AND u.media_id = a.id
  WHERE a.file_name = 'load.png' AND a.created_at >= $1`;

async function uploadsRows(run, world, name, phase) {
  if (name !== "uploads" || !run.scale.checkUploads) return phase();
  const since = (await world.watch.query("SELECT clock_timestamp() AS at")).rows[0].at;
  const found = await phase();
  const sizes = (await world.watch.query(UPLOADS_SQL, [since])).rows[0];
  return [...found, uploadSizesRow(sizes)];
}

// The scenarios alone, signing in last, then all of them together at fixed shares of one total rate.
async function k6Scenarios(run, world, { deadline, ...where }) {
  const { seconds, mixed } = run.scale.ramp;
  const minutes = run.scale.minutes;
  run.constrained = "the load generator is not pinned and shares the cores of the app";
  run.breakpoints.order = `alone, signing in last: ${RUNNABLE.map((one) => one.name).join(", ")}; then mixed`;
  for (const scenario of SCENARIOS) {
    if (scenario.reason) {
      run.rows.push({ name: `k6 ${scenario.name} breakpoint`, value: null, notRun: scenario.reason });
      continue;
    }
    if (Date.now() > deadline) return { incomplete: `the deadline passed before ${scenario.name}` };
    const { plan, limitedBy } = aloneRamp(run.scale.ramp, minutes.k6, scenario.name);
    const queueBound = !["browsing", "signingIn"].includes(scenario.name);
    const options = { ...where, scenario: scenario.name, plan, limitedBy, queueBound };
    run.rows.push(
      ...(await scenarioRows(scenario.name, () =>
        uploadsRows(run, world, scenario.name, async () => [
          breakpointRow(scenario.name, await k6Run(run, world, options)),
        ]),
      )),
    );
  }
  run.breakpoints.skipped = SCENARIOS.filter((one) => one.reason).map((one) => ({
    scenario: one.name,
    reason: one.reason,
  }));
  if (Date.now() > deadline) {
    run.rows.push({
      name: "k6 mixed breakpoint",
      value: null,
      notRun: "the phase deadline passed before it",
    });
    return { incomplete: "the deadline passed before mixed" };
  }
  const total = stagesFor({
    start: mixed[0],
    ceiling: mixed[1],
    seconds,
    minutes: minutes.mixed,
    usersAt: mixedUsers,
  });
  const plan = mixedPlan({ stages: total.stages });
  run.rows.push(
    ...(await scenarioRows("mixed", async () =>
      mixedRows(
        await k6Run(run, world, {
          ...where,
          scenario: "mixed",
          plan,
          limitedBy: total.limitedBy,
          judge: mixedBreakpointOf,
          queueBound: true,
        }),
      ),
    )),
  );
}

// ---------------------------------------------------------------------------------------------------------------------

// Every database log line that carries a duration (the statements over 200 ms and their plans) and the two lines of a lock
// wait, "still waiting for" at its start and "acquired" at its end. Picked inside the container, since the whole log of a
// run is far larger than what a read from outside can hold.
function saveSlowStatements(run, world, secrets) {
  const pick = "grep -hE 'duration: |still waiting for|acquired .*Lock' $PGDATA/log/*";
  const found = spawnSync("docker", ["exec", world.database, "sh", "-c", pick], {
    encoding: "utf8",
    maxBuffer: 256 << 20,
    timeout: 60_000,
  });
  const kept = boundedServiceLog(found.stdout ?? "", SERVICE_LOG_BOUND);
  writeFileSync(join(run.out, "logs", "database-slow.log"), logOrRefusal(kept, secrets));
  // The newest lines lose the plans of an early burst, so each statement's slowest of the whole run is kept beside them.
  const plans = slowestPlans(found.stdout ?? "", SERVICE_LOG_BOUND.bytes);
  writeFileSync(join(run.out, "logs", "database-plans.log"), logOrRefusal(plans, secrets));
  // grep ends 1 when no line matched, which is a log that was read.
  run.rows.push(...commitWaitRows(found.status === 0 || found.status === 1 ? found.stdout : null));
}

// The hundred statements that took the most planning and execution time over the run. pg_stat_statements has already
// replaced every literal, and each text is cut at 1000 characters. Asked through the database's own client, since the
// run's connections may have gone with a restart.
function saveStatementTotals(run, world, secrets) {
  const sql = `SELECT coalesce(json_agg(t), '[]') FROM (
    SELECT left(query, 1000) AS query, calls, round(total_exec_time::numeric, 1) AS total_exec_time,
           round(mean_exec_time::numeric, 3) AS mean_exec_time, round(total_plan_time::numeric, 1) AS total_plan_time,
           round(mean_plan_time::numeric, 3) AS mean_plan_time, plans, rows, shared_blks_hit, shared_blks_read
      FROM pg_stat_statements WHERE dbid = (SELECT oid FROM pg_database WHERE datname = current_database())
      ORDER BY pg_stat_statements.total_exec_time + pg_stat_statements.total_plan_time DESC LIMIT 100) t`;
  const psql = ["exec", world.database, "psql", "-U", "postgres", "-d", "shoutory", "-At", "-c", sql];
  const asked = spawnSync("docker", psql, { encoding: "utf8", maxBuffer: 64 << 20, timeout: 60_000 });
  const failure = JSON.stringify({ unavailable: `psql exited ${asked.status}`, stderr: asked.stderr });
  const text = asked.status === 0 ? asked.stdout : failure;
  writeFileSync(join(run.out, "logs", "pg-stat-statements.json"), logOrRefusal(text, secrets));
}

// What the stack's containers said, kept before the stack is removed on every run, so a failed phase and a stall in a
// healthy one can both be read afterwards. The database writes its own log to a file in its data folder, so that file is
// read from inside the container.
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
  // The artifact is public: a text that holds one of the stack's secrets is replaced by a refusal naming it.
  const secrets = stackSecrets(world.stack.env);
  writeFileSync(join(run.out, "logs", "stack.log"), logOrRefusal(text, secrets));
  saveSlowStatements(run, world, secrets);
  saveStatementTotals(run, world, secrets);
  for (const service of APP_SERVICES) {
    // A service the suite does not run is unknown to compose, which answers no ids.
    const ids = inStack(["ps", "--all", "-q", service]).stdout.trim().split("\n").filter(Boolean);
    for (const [at, id] of ids.entries()) {
      const whole = spawnSync("docker", ["logs", "--timestamps", id], {
        encoding: "utf8",
        maxBuffer: 256 << 20,
      });
      const kept = boundedServiceLog(`${whole.stdout}${whole.stderr}`, SERVICE_LOG_BOUND);
      const file = at === 0 ? `${service}.log` : `${service}-${at + 1}.log`;
      writeFileSync(join(run.out, "logs", file), logOrRefusal(kept, secrets));
    }
  }
}

// A connection to a database that no longer answers never finishes closing, and the run must not wait for it.
const closing = (client) => Promise.race([client?.end().catch(() => undefined), sleep(10_000)]);

// What the database holds once the load is over, asked on a connection of its own since the observer's may have gone with a
// restart. The summary is public: an answer that holds one of the stack's secrets is replaced by a refusal naming it.
async function saveAudit(run, world) {
  const { SHOUTORY_POSTGRES_PASSWORD: password } = process.env;
  let client;
  const taken = async () => {
    client = await connect(world, password);
    await client.query("SET statement_timeout = '60s'");
    const audit = await takeAudit(client, { samples: { workspace: world.targets?.[0]?.workspace } });
    const text = logOrRefusal(JSON.stringify(audit), stackSecrets(world.stack.env));
    return text.startsWith("refused:") ? { notMeasured: `not measured: ${text.trim()}` } : audit;
  };
  try {
    run.audit = await within(taken(), AUDIT_LIMIT_MS);
  } catch (error) {
    run.audit = { notMeasured: `not measured: ${error.message}` };
  } finally {
    await closing(client);
  }
}

// The phases that need the stack, in order; the stack and its connections are closed whatever happens.
// What the phases of the guarantees suite use of the run: the observer, a new database connection after a restart, and k6.
function troubleWorld(run, world, recoveryRate) {
  world.recoveryRate = recoveryRate;
  world.sleep = sleep;
  world.call = call;
  world.docker = docker;
  world.burst = { prepare: prepareBurst, work: burstWork };
  world.people = async () => {
    const { APP_ORIGIN } = await import("../../e2e/support/stack.ts");
    return loadPeople(world, { url: APP_URL, origin: APP_ORIGIN });
  };
  world.control = (body) => control(world.simulatorModule.simulators(), body);
  world.stopK6 = (scenario) => spawnSync("docker", ["stop", "--time", "5", k6Name(scenario)]);
  world.observed = (name, work) => observed(run, world, name, work);
  world.lost = [];
  // The old clients are dead with the restart and are replaced, not ended. Answers how many tries failed before the database
  // took a connection; the wait is bounded.
  world.reconnect = async () => {
    const { SHOUTORY_POSTGRES_PASSWORD: password } = process.env;
    const tries = await waitFor(
      async () => (await connect(world, password)).end().then(() => true),
      "the database",
    );
    [world.client, world.watch] = [await connect(world, password), await connect(world, password)];
    return tries;
  };
}

// The write burst runs ahead of the k6 phase: each observed phase resets the statement totals, so the totals the audit
// reads at the end are those of the mixed run.
const capacityPhases = (run, world, minutes) => [
  ["api", minutes.api, () => apiPhase(run, world)],
  ["writes", minutes.writes, () => writesPhase(run, world, writerOf(world), log)],
  ["volume", minutes.volume, (limits) => volumePhase(run, world, limits)],
  ["write-burst", minutes.writeBurst, withK6(run, world, writeBurstPhase)],
  ["k6", minutes.k6 * RUNNABLE.length + minutes.mixed, (limits) => k6Phase(run, world, limits)],
];

const pagesPhases = (run, world, minutes) => [["web", minutes.web, (limits) => webPhase(run, world, limits)]];

// A job cut before its last screen is not a measurement of the pages: every missing one is a row, and the job is red.
function nameNotReached(run, world) {
  if (!world.pages) return;
  const missed = notReached(world.pages.screens, world.pages.rows, world.pages.shard);
  if (missed.length === 0) return;
  run.rows.push(...notReachedRows(missed));
  run.failed = `${missed.length} screens were not reached; each has a row`;
  log(missed.map((one) => `not reached: ${one.screen} ${one.viewport} ${one.locale}`).join("\n"));
}

// The recovery and the fault phases drive k6 through `world.k6Invoke`, set up with the work folder for the phase's length.
const withK6 = (run, world, phaseWork) => (limits) =>
  withK6Work(run, world, (where) => {
    world.k6Invoke = (options) => k6Invoke(run, { ...where, ...options });
    return phaseWork(run, world, limits);
  });

const guaranteesPhases = (run, world, minutes) => [
  ["burst", minutes.burst, (limits) => burstPhase(run, world, limits)],
  ["recovery", minutes.recovery, withK6(run, world, recoveryPhase)],
  ["fault", minutes.fault, withK6(run, world, faultPhase)],
];

const scalePhases = (run, world, minutes) => [
  ["web-large", minutes.webLarge, (limits) => webLargePhase(run, world, limits)],
  [
    "streams",
    minutes.streams,
    async () => {
      const { APP_ORIGIN } = await import("../../e2e/support/stack.ts");
      return streamsPhase(run, world, { origin: APP_ORIGIN, ...run.scale.streams });
    },
  ],
  ["calibrate", minutes.calibrate, withK6(run, world, chooseSoakRate)],
  ["neighbour", minutes.neighbour, withK6(run, world, neighbourPhase)],
];

// The soak holds one rate the whole time; the rate is chosen first, from the input, a committed full summary or a calibration.
const soakPhases = (run, world, minutes) => [
  ["calibrate", minutes.calibrate, withK6(run, world, chooseSoakRate)],
  ["soak", minutes.soak, withK6(run, world, soakPhase)],
];

// A stress case ends itself before its phase's deadline, so it is never left running beside the next one.
const inTime = (world, phases) =>
  phases.map(([name, minutes, work]) => [
    name,
    minutes,
    (limits) => untilDeadline(world, limits.deadline, () => work(limits)),
  ]);

// The administrator's figures are read after the cases that make them, and before the streams restart the copies again.
const stressPhases = (run, world, minutes) =>
  inTime(world, [
    ["two-copies", minutes.two, withK6(run, world, twoCopiesPhase)],
    ["case-1", minutes.case1, withK6(run, world, contentionPhase)],
    ["case-2", minutes.case2, withK6(run, world, lostProcessPhase)],
    ["case-18", minutes.case18, () => figuresPhase(run, world)],
    ["case-10", minutes.case10, withK6(run, world, streamRestartPhase)],
  ]);

const faultPhases = (run, world, minutes) =>
  inTime(world, [
    ["case-3", minutes.case3, withK6(run, world, networkFaultPhase)],
    ["case-4", minutes.case4, withK6(run, world, heldPoolsPhase)],
    [
      "case-13",
      minutes.case13,
      (limits) => world.observed("case-13", () => withK6(run, world, mailDownPhase)(limits)),
    ],
    // Last: it moves the app to another storage.
    [
      "case-5",
      minutes.case5,
      (limits) => world.observed("case-5", () => withK6(run, world, storageLostPhase)(limits)),
    ],
  ]);

// The figures of the killed copy are read right after the spike, while its requests are recent.
const basePhases = (run, world, minutes) =>
  inTime(world, [
    ["case-6", minutes.case6, withK6(run, world, floodPhase)],
    ["case-7", minutes.case7, withK6(run, world, spikePhase)],
    ["case-18", minutes.case18, () => killedApiPhase(run, world)],
    ["case-8", minutes.case8, withK6(run, world, slowClientsPhase)],
    ["case-14", minutes.case14, withK6(run, world, limitsPhase)],
    ["case-15", minutes.case15, withK6(run, world, manyUsersPhase)],
  ]);

// Case 16 reads in the workspace case 11 planted its backlog in. Each case's checkpoints and oldest open transaction go to
// a file of its own.
const largePhases = (run, world, minutes) =>
  inTime(world, [
    [
      "case-11",
      minutes.case11,
      (limits) => world.observed("case-11", () => withK6(run, world, backlogPhase)(limits)),
    ],
    ["case-16", minutes.case16, () => world.observed("case-16", () => longReadsPhase(run, world))],
    ["case-17", minutes.case17, () => world.observed("case-17", () => purgePhase(run, world))],
  ]);

const limitedPhases = (run, world, minutes) =>
  inTime(world, [
    ["case-9", minutes.case9, withK6(run, world, disksFullPhase)],
    ["case-12", minutes.case12, () => largeUploadsPhase(run, world)],
  ]);

const FAULT_PHASES = [
  lostNamePhase,
  longRefusalPhase,
  endsWorkerPhase,
  openTransactionPhase,
  hangingReceiverPhase,
  lineOrderPhase,
  heldCommitPhase,
];

// F4 also writes the database's checkpoints and oldest open transaction.
const provingPhases = (run, world, minutes) =>
  inTime(
    world,
    FAULT_PHASES.map((faultPhaseOf, at) => {
      const name = `case-f${at + 1}`;
      const work = withK6(run, world, faultPhaseOf);
      const read = name === "case-f4" ? (limits) => world.observed(name, () => work(limits)) : work;
      return [name, minutes[`caseF${at + 1}`], read];
    }),
  );

// A stress case's phase also writes what every container of the stack took of the processor while it ran.
const sampledPhase = (run, world, suite, name, work) => {
  if (!suite.startsWith("stress-")) return work;
  return async (limits) => {
    const containers = Object.fromEntries([["database", world.database], ...world.services]);
    const sampling = startCpuSamples({ containers });
    try {
      return await work(limits);
    } finally {
      run.write(`cpu-${name}.json`, await sampling.stop());
    }
  };
};

// The phases that need the stack, in order; the stack and its connections are closed whatever happens.
async function withStack(run, suite) {
  const world = {};
  const environment = { ...process.env };
  try {
    world.stackModule = await import("../../e2e/support/stack.ts");
    world.simulatorModule = await import("../../e2e/fixtures/simulators.ts");
    const ledger = await import("../../e2e/support/control.ts");
    [world.rows, world.seen, world.say] = [ledger.ledgerRows, ledger.seen, ledger.say];
    const minutes = run.scale.minutes;
    troubleWorld(run, world, run.recoveryRate);
    await phase(run, "setup", minutes.setup, () => setup(run, world, suite));
    world.previousSummary = run.previous;
    const phasesOf = {
      capacity: capacityPhases,
      pages: pagesPhases,
      guarantees: guaranteesPhases,
      soak: soakPhases,
      scale: scalePhases,
      "stress-a": stressPhases,
      "stress-b": faultPhases,
      "stress-c": basePhases,
      "stress-d": largePhases,
      "stress-e": limitedPhases,
      "stress-f": provingPhases,
    };
    const measuring = phasesOf[suite](run, world, minutes);
    for (const [name, minutes, work] of measuring) {
      await phaseAfter(run, "setup", name, minutes, sampledPhase(run, world, suite, name, work));
    }
    if (suite === "pages") nameNotReached(run, world);
    if (suite === "capacity") {
      for (const [name, reason] of NOT_RUN) run.rows.push({ name, value: null, notRun: reason });
      markSkipped(run, "profile", minutes.profile, NOT_RUN[0][1]);
    }
  } finally {
    if (world.stack) saveStackLogs(run, world);
    if (world.stack) await saveAudit(run, world);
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

const wholeOf = (scale, suite) => wholeMinutes(suite, scale.minutes, RUNNABLE.length);

// The suite and the recovery rate come from the environment, which is where the workflow puts its inputs.
function chosen(scaleName) {
  const suite = process.env.SUITE ?? "capacity";
  if (!SUITE_MINUTES[suite])
    throw new Error(`unknown suite ${suite}: ${Object.keys(SUITE_MINUTES).join(", ")}`);
  const rate = Number(process.env.RECOVERY_RATE ?? DEFAULT_RECOVERY_RATE);
  if (!Number.isInteger(rate) || rate < 1)
    throw new Error("RECOVERY_RATE is a whole number of sessions a second");
  return { suite, rate, scale: { ...SCALES[scaleName], minutes: SUITE_MINUTES[suite][scaleName] } };
}

// What the summary records about a suite beside the machine.
function suiteFacts(one, suite, rate) {
  if (suite === "guarantees")
    return {
      recoveryRatePerSecond: rate,
      recoveryRateUsed: one.recoveryFound?.rate ?? null,
      recoveryRatesTried: one.recoveryFound?.tried ?? [],
    };
  if (suite === "soak")
    return { soakRatePerSecond: one.soakRate?.rate ?? null, soakRateSource: one.soakRate?.source ?? null };
  return {};
}

async function main() {
  const [scaleName, out] = process.argv.slice(2);
  if (!SCALES[scaleName] || !out)
    throw new Error("usage: node perf/measure/run.mjs <smoke|full> <output folder>");
  const { suite, rate, scale } = chosen(scaleName);
  mkdirSync(out, { recursive: true });
  const previous = readPrevious(PREVIOUS_SUMMARY);
  const run = createRun({
    scale,
    out,
    disk: existsSync("/mnt") ? "/mnt" : ".",
    freeGiB,
    minutes: wholeOf(scale, suite) - TEARDOWN_MINUTES,
    build: (one) =>
      buildSummary({
        rows: one.rows,
        phases: one.phases,
        breakpoints: one.breakpoints,
        bottleneck: one.bottleneck,
        constrained: one.constrained,
        statements: one.statements.slice(0, 20),
        audit: one.audit,
        previous,
        machine: {
          ...machine(),
          pinning: one.pinning ?? null,
          scale: scaleName,
          suite,
          ...suiteFacts(one, suite, rate),
        },
      }),
  });
  run.recoveryRate = rate;
  run.previous = previous;
  // Whatever keeps this process alive (a browser, a connection, a child), the run ends by its own limit.
  const watchdog = setTimeout(() => {
    run.failed = "the run did not end within its limit";
    run.flush();
    process.exit(1);
  }, wholeOf(scale, suite) * 60_000).unref();
  await guarded(run, async () => {
    await withStack(run, suite);
    if (suite === "capacity")
      await phaseAfter(run, "setup", "approval", scale.minutes.approval, (limits) =>
        approvalPhase(run, limits),
      );
  }).catch((error) => log(`the run failed: ${error.message}`));
  clearTimeout(watchdog);
  process.exit(exitCode(run));
}

await main();
