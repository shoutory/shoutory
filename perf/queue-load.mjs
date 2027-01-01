// Run alone after a build, from the repository root (needs Docker; refuses to start when another container runs):
//
//   node perf/queue-load.mjs [steady seconds, default 600] [burst posts, default 500] [idle seconds, default 120]
//                            [settle seconds after the burst, default 300]
//
// What the job queue costs under load, on the e2e image stack (role `all`: the API, the worker and the relays share one
// process). Real sessions and posts go through the API; each workspace connects its own Discord simulator webhook, so no
// per-webhook limit throttles the burst. PostgreSQL gets `pg_stat_statements` through ALTER SYSTEM and a restart. Four
// phases, each with `pg_stat_statements` reset first: idle, a steady publish-plus-media load, a burst of due posts and a
// settle with no new load. The
// API read timings come from a second process and the load from a third, so neither shares an event loop with the other.
import { fork } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { crc32, deflateSync } from "node:zlib";
import {
  assertAlone,
  call,
  containerOf,
  docker,
  machine,
  memoryMiB,
  registerFounder,
  session,
  summary,
  wholeArgument,
} from "./baseline/api-latency.mjs";

const WORKSPACES = 20;
const READS_PER_SECOND = 5;
const PER_MINUTE = 30;
const SELF = fileURLToPath(import.meta.url);
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const log = (line) => process.stderr.write(`${line}\n`);

const READ_PATHS = (workspace) => [
  "/api/v1/workspaces?limit=50",
  `/api/v1/workspaces/${workspace}/posts?limit=50`,
  `/api/v1/workspaces/${workspace}/channels?limit=50`,
];

// ---------------------------------------------------------------------------------------------------------------------
// The two children. Each answers one message at a time over the IPC channel of its parent.

// A valid PNG of random pixels, so no two files share a digest (an upload of known bytes is answered, not stored) and
// the file is about 100 KiB because deflate stores random data.
function png(side = 184) {
  const rows = Buffer.concat(
    Array.from({ length: side }, () => Buffer.concat([Buffer.alloc(1), randomBytes(side * 3)])),
  );
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const head = Buffer.alloc(4);
    head.writeUInt32BE(data.length);
    const tail = Buffer.alloc(4);
    tail.writeUInt32BE(crc32(body));
    return Buffer.concat([head, body, tail]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(side, 0);
  header.writeUInt32BE(side, 4);
  header.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(rows, { level: 0 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

const BASE = (workspace) => `/api/v1/workspaces/${workspace}`;
const withKey = () => ({ "idempotency-key": randomUUID() });

async function uploadedImage(cookie, workspace) {
  const bytes = png();
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const registered = { file_name: "load.png", mime: "image/png", byte_size: bytes.length, sha256 };
  const made = (await call("POST", `${BASE(workspace)}/media`, registered, cookie)).json.data;
  await call("PUT", made.url, bytes, cookie, { "content-type": "application/octet-stream" });
  await call("POST", `${BASE(workspace)}/media/${made.id}/complete`, undefined, cookie);
  const began = performance.now();
  for (let tries = 0; tries < 240; tries += 1) {
    const { json } = await call("GET", `${BASE(workspace)}/media/${made.id}`, undefined, cookie);
    if (json.data.state === "ready") return { id: made.id, readyMs: performance.now() - began };
    if (json.data.state === "rejected") throw new Error(`the image was rejected: ${json.data.reject_reason}`);
    await sleep(500);
  }
  throw new Error("the image was not ready in 120 s");
}

const draftOf = (channel, text, media) => ({
  draft: {
    variants: [
      {
        channel_id: channel,
        locale: null,
        post_type: media ? "image" : "text",
        text,
        parts: [],
        settings: {},
        media: media ? [{ media_id: media, alt_text: null, crop: null }] : [],
      },
    ],
  },
});

const createPost = async (cookie, target, draft) =>
  (await call("POST", `${BASE(target.workspace)}/posts`, draft, cookie)).json.data;

// A publish and a schedule by a session name the version it read, as the app does.
const read = (post) => ({ ...withKey(), "if-match": `"${post.version_id}"` });

async function publishOne(cookie, target, number) {
  const image = await uploadedImage(cookie, target.workspace);
  const post = await createPost(cookie, target, draftOf(target.channel, `load ${number}`, image.id));
  await call("POST", `${BASE(target.workspace)}/posts/${post.id}/publish`, {}, cookie, read(post));
  return image.readyMs;
}

async function scheduleOne(cookie, target, number, localDue) {
  const post = await createPost(cookie, target, draftOf(target.channel, `burst ${number}`));
  const when = { local_due: localDue };
  await call("POST", `${BASE(target.workspace)}/posts/${post.id}/schedule`, when, cookie, read(post));
}

async function steadyLoad(state, seconds) {
  const running = new Set();
  const readyMs = [];
  const errors = [];
  let started = 0;
  const every = 60_000 / PER_MINUTE;
  const end = Date.now() + seconds * 1000;
  for (let at = Date.now(); at < end; at += every) {
    const target = state.targets[started % state.targets.length];
    started += 1;
    const run = publishOne(state.cookie, target, started)
      .then((ms) => readyMs.push(ms))
      .catch((error) => errors.push(String(error.message).slice(0, 300)))
      .finally(() => running.delete(run));
    running.add(run);
    await sleep(Math.max(0, at + every - Date.now()));
  }
  await Promise.all(running);
  // "Accepted" is the answer of the publish call; the end states of these posts are not read here. The time an image
  // took to become ready is polled every 500 ms, so it has that granularity.
  return {
    started,
    accepted: readyMs.length,
    failed: errors.length,
    imageReadyMs: summary(readyMs),
    errors: errors.slice(0, 5),
  };
}

export async function prepareBurst(state, count, localDue) {
  const errors = [];
  let next = 0;
  let scheduled = 0;
  // Several people's sessions share the writes, so that one person's request limit does not stop the preparation.
  const cookies = state.cookies ?? [state.cookie];
  const lane = async () => {
    for (let number = next; number < count; number = next) {
      next += 1;
      try {
        const cookie = cookies[number % cookies.length];
        await scheduleOne(cookie, state.targets[number % state.targets.length], number, localDue);
        scheduled += 1;
      } catch (error) {
        errors.push(String(error.message).slice(0, 300));
      }
    }
  };
  await Promise.all(Array.from({ length: 8 }, lane));
  return { requested: count, scheduled, failed: errors.length, errors: errors.slice(0, 5) };
}

const listFor = (bucket, phase, key) => {
  bucket[phase] ??= {};
  bucket[phase][key] ??= [];
  return bucket[phase][key];
};

// Round-robin reads at a steady rate, each timing tagged with the phase the parent last named.
async function readLoop(state, until) {
  const paths = READ_PATHS(state.targets[0].workspace);
  for (let count = 0; !until.stopped; count += 1) {
    const path = paths[count % paths.length];
    const phase = state.phase;
    const began = performance.now();
    try {
      await call("GET", path, undefined, state.cookie);
      listFor(state.samples, phase, path).push(performance.now() - began);
    } catch (error) {
      listFor(state.failures, phase, "all").push(String(error.message).slice(0, 200));
    }
    await sleep(Math.max(0, 1000 / READS_PER_SECOND - (performance.now() - began)));
  }
}

const generic = (path) => path.replace(/\/workspaces\/[0-9a-f-]{36}/, "/workspaces/{id}");
const mapValues = (object, change) =>
  Object.fromEntries(Object.entries(object).map(([key, value]) => [key, change(value, key)]));

const readReport = (state) => ({
  report: mapValues(state.samples, (paths) =>
    Object.fromEntries(Object.entries(paths).map(([path, times]) => [generic(path), summary(times)])),
  ),
  failures: mapValues(state.failures, (lists) => {
    const all = lists.all ?? [];
    return { count: all.length, first: all.slice(0, 3) };
  }),
});

function child(kind) {
  const state = { phase: "idle", samples: {}, failures: {} };
  const until = { stopped: false };
  let reading;
  const commands = {
    init: (message) => Object.assign(state, message.state),
    read: () => {
      reading = readLoop(state, until);
    },
    phase: (message) => {
      state.phase = message.name;
    },
    steady: (message) => steadyLoad(state, message.seconds),
    prepare: (message) => prepareBurst(state, message.count, message.localDue),
    report: async () => {
      until.stopped = true;
      await reading;
      return readReport(state);
    },
  };
  process.on("message", async (message) => {
    try {
      process.send({ ok: (await commands[message.cmd](message)) ?? true });
    } catch (error) {
      process.send({ error: String(error.stack ?? error) });
    }
  });
  process.send({ ok: kind });
}

// ---------------------------------------------------------------------------------------------------------------------
// The parent: the stack, the database settings, the three phases and the samples taken while they run.

const ask = (target, message) =>
  new Promise((resolve, reject) => {
    target.once("message", (reply) => (reply.error ? reject(new Error(reply.error)) : resolve(reply.ok)));
    target.send(message);
  });
const spawnChild = (kind) =>
  new Promise((resolve, reject) => {
    const made = fork(SELF, ["--child", kind], { stdio: ["inherit", "inherit", "inherit", "ipc"] });
    made.once("message", () => resolve(made));
    made.once("error", reject);
  });

const RELAYS = String.raw`app\.(outbox_(claim|mark|fail|heartbeat)|email_outbox_(claim|mark))`;
const OWN_DATABASE =
  "dbid = (SELECT oid FROM pg_database WHERE datname = 'shoutory') AND query !~ 'pg_stat_'";
const STATEMENT_GROUPS = String.raw`
  SELECT CASE WHEN query ~ '\mpgboss\M' THEN 'pg-boss'
              WHEN query ~ '${RELAYS}' THEN 'outbox relays'
              ELSE 'everything else' END AS grp, sum(calls)::bigint, round(sum(total_exec_time))::bigint
    FROM pg_stat_statements WHERE ${OWN_DATABASE} GROUP BY 1 ORDER BY 1`;
const STATEMENT_TOP = String.raw`
  SELECT calls, round(total_exec_time)::bigint, left(regexp_replace(query, '\s+', ' ', 'g'), 110)
    FROM pg_stat_statements
   WHERE ${OWN_DATABASE} AND query !~ '\mpgboss\M' AND query !~ '${RELAYS}'
   ORDER BY total_exec_time DESC LIMIT 8`;
const TABLES = `
  SELECT t.name, coalesce(sum(s.n_live_tup), 0)::bigint, coalesce(sum(s.n_dead_tup), 0)::bigint,
         coalesce(sum(s.autovacuum_count), 0)::bigint, count(*)
    FROM (VALUES ('pgboss.job'), ('pgboss.queue'), ('app.outbox'), ('app.email_outbox'), ('app.operations')) AS t(name)
   CROSS JOIN LATERAL (
     SELECT tree.relid FROM pg_partition_tree(t.name::regclass) AS tree WHERE tree.isleaf
     UNION ALL
     SELECT t.name::regclass::oid WHERE NOT EXISTS (SELECT 1 FROM pg_partition_tree(t.name::regclass))
   ) AS leaf
    LEFT JOIN pg_stat_user_tables AS s ON s.relid = leaf.relid
   GROUP BY t.name ORDER BY t.name`;
const XMIN = `
  SELECT coalesce(max(age(backend_xmin)), 0)::bigint,
         coalesce(round(extract(epoch FROM now() - min(xact_start))), 0)::bigint
    FROM pg_stat_activity WHERE datname = 'shoutory' AND backend_xmin IS NOT NULL AND pid <> pg_backend_pid()`;

export async function startStackFor(stackModule, simulatorModule) {
  const files = await simulatorModule.prepareSimulators();
  const stack = stackModule.startStack(files.env);
  simulatorModule.publishSimulators(files, {
    port: stack.simulatorPort,
    controlPort: stack.controlPort,
    controlToken: stack.controlToken,
  });
  process.env.SHOUTORY_E2E_MAIL_URL = stack.mailUrl;
  process.env.SHOUTORY_E2E_PROJECT = stack.project;
  for (const [name, value] of Object.entries(stack.env))
    if (name.startsWith("SHOUTORY_") && value !== undefined) process.env[name] = value;
  return { files, stack };
}

const PSQL = ["exec", "-T", "postgres", "psql", "-U", "postgres", "-d", "shoutory", "-v", "ON_ERROR_STOP=1"];
function databaseOf(composeInStack) {
  const psql = (sql) => composeInStack([...PSQL, "-At", "-F", "\t", "-c", sql]).stdout.trim();
  const rows = (sql) =>
    psql(sql)
      .split("\n")
      .filter(Boolean)
      .map((line) => line.split("\t"));
  return { psql, rows };
}

// Without a change to e2e support: ALTER SYSTEM, then both services restart so the app's pools start afresh.
async function enableStatements(composeInStack, psql) {
  psql("ALTER SYSTEM SET shared_preload_libraries = 'pg_stat_statements'");
  psql("ALTER SYSTEM SET compute_query_id = 'on'");
  composeInStack(["restart", "postgres"]);
  const ready = ["exec", "-T", "postgres", "pg_isready", "-U", "postgres"];
  for (let tries = 0; tries < 60 && composeInStack(ready, true).status !== 0; tries += 1) await sleep(2000);
  composeInStack(["restart", "shoutory"]);
  composeInStack(["up", "--detach", "--wait", "--wait-timeout", "300"]);
  psql("CREATE EXTENSION IF NOT EXISTS pg_stat_statements");
  return {
    shared_preload_libraries: psql("SHOW shared_preload_libraries"),
    compute_query_id: psql("SHOW compute_query_id"),
    version: psql("SHOW server_version"),
  };
}

// A person may make 10 organizations and workspaces a day and start 10 connects in 10 minutes, so the setup (never
// the measurement) empties those buckets as the superuser before each creation.
async function connectedWorkspaces(webhookToken, psql) {
  const refill = () =>
    psql(
      "DELETE FROM app.rate_buckets WHERE scope IN ('tenant_create', 'connect_start', 'connect_callback')",
    );
  refill();
  const organization = (await call("POST", "/api/v1/organizations", { name: "queue org", type: "agency" }))
    .json.data;
  const targets = [];
  for (let number = 0; number < WORKSPACES; number += 1) {
    refill();
    const made = { organization_id: organization.id, name: `queue ${number}`, default_tz: "UTC" };
    const workspace = (await call("POST", "/api/v1/workspaces", made)).json.data.id;
    const secret = `https://discord.com/api/webhooks/9${String(number + 1).padStart(17, "0")}/${webhookToken}`;
    const connected = await call("POST", `${BASE(workspace)}/connect/discord/secret`, { secret });
    targets.push({ workspace, channel: connected.json.data.channel_id });
  }
  return targets;
}

const stat = (list) =>
  list.length === 0
    ? null
    : {
        avg: Math.round((list.reduce((sum, value) => sum + value, 0) / list.length) * 10) / 10,
        max: Math.max(...list),
      };
const spacing = (times) =>
  times.length < 2 ? null : Math.round((times.at(-1) - times[0]) / (times.length - 1) / 100) / 10;

// A step sleeps 5 s and then samples the xmin horizon; every sixth step also takes the tables, CPU and memory. The
// calls take time of their own, so the report gives the measured spacing of each series, not the nominal one. CPU is
// `docker stats` CPU %, a percentage of one vCPU (it can pass 100).
function meterOf({ rows, app, database }) {
  const taken = { xmin: [], tables: [], cpu: { app: [], database: [] }, mem: { app: [], database: [] } };
  const at = { xmin: [], tables: [] };
  const tableRow = ([table, live, dead, vacuums, leaves]) => [
    table,
    { live: Number(live), dead: Number(dead), autovacuums: Number(vacuums), leaves: Number(leaves) },
  ];
  return {
    sample(step) {
      const [[age, horizon]] = rows(XMIN);
      taken.xmin.push({ age: Number(age), horizonSeconds: Number(horizon) });
      at.xmin.push(Date.now());
      if (step % 6 !== 0) return;
      taken.tables.push(Object.fromEntries(rows(TABLES).map(tableRow)));
      at.tables.push(Date.now());
      for (const [label, id] of [
        ["app", app],
        ["database", database],
      ]) {
        taken.cpu[label].push(
          Number.parseFloat(docker("stats", "--no-stream", "--format", "{{.CPUPerc}}", id)),
        );
        taken.mem[label].push(memoryMiB(id));
      }
    },
    report: () => ({
      xmin: {
        maxAgeXids: Math.max(0, ...taken.xmin.map((one) => one.age)),
        maxHorizonSeconds: Math.max(0, ...taken.xmin.map((one) => one.horizonSeconds)),
        samples: taken.xmin.length,
        spacingSeconds: spacing(at.xmin),
      },
      tables: {
        samples: taken.tables.length,
        spacingSeconds: spacing(at.tables),
        first: taken.tables.at(0),
        last: taken.tables.at(-1),
        series: taken.tables,
      },
      cpuPercentOfOneVcpu: { app: stat(taken.cpu.app), database: stat(taken.cpu.database) },
      memMiB: { app: stat(taken.mem.app), database: stat(taken.mem.database) },
      cpuMemSamples: taken.cpu.app.length,
    }),
  };
}

const statementsOf = ({ psql, rows }) => ({
  groups: rows(STATEMENT_GROUPS).map(([group, calls, ms]) => ({
    group,
    calls: Number(calls),
    totalExecMs: Number(ms),
  })),
  topOther: rows(STATEMENT_TOP).map(([calls, ms, query]) => ({
    calls: Number(calls),
    totalExecMs: Number(ms),
    query,
  })),
  dealloc: Number(psql("SELECT dealloc FROM pg_stat_statements_info")),
});

// One phase: statements reset, the reader told its name, samples until `work` settles, then the statements read.
async function phase(world, name, work) {
  world.database.psql("SELECT pg_stat_statements_reset()");
  await ask(world.reader, { cmd: "phase", name });
  const meter = meterOf({ ...world.database, app: world.app, database: world.databaseContainer });
  const began = Date.now();
  let finished = false;
  const done = work().finally(() => {
    finished = true;
  });
  for (let step = 0; !finished; step += 1) {
    meter.sample(step);
    await Promise.race([done, sleep(5000)]);
  }
  const result = await done;
  return {
    name,
    seconds: Math.round((Date.now() - began) / 1000),
    work: result,
    statements: statementsOf(world.database),
    ...meter.report(),
  };
}

const TERMINAL = ["published", "failed", "cancelled", "missed", "needs_human", "unverified"];

// The burst: the posts were scheduled for one minute still ahead. This waits until the operations of that minute are as
// many as were scheduled and every one has ended, and throws when ten minutes after the due time they are not.
export async function burstWork({ rows }, due, prepared) {
  const stamp = due.toISOString();
  const deadline = due.getTime() + 600_000;
  let counts = [];
  for (;;) {
    counts = rows(`SELECT state, count(*) FROM app.operations WHERE due_at = '${stamp}' GROUP BY state`);
    const total = counts.reduce((sum, [, count]) => sum + Number(count), 0);
    const open = counts.filter(([state]) => !TERMINAL.includes(state));
    if (total === prepared.scheduled && open.length === 0) break;
    if (Date.now() > deadline) {
      throw new Error(
        `the burst did not end: ${total} operations of ${prepared.scheduled} scheduled, states ${JSON.stringify(counts)}`,
      );
    }
    await sleep(2000);
  }
  // How late the effect began, from each operation's first commit attempt: a retry is not a second post.
  const first = new Map();
  for (const [operation, attempt, seconds] of rows(
    `SELECT o.id, a.attempt_no, round(extract(epoch FROM a.effect_started_at - o.due_at)::numeric, 1)
       FROM app.operations o JOIN app.operation_attempts a ON a.operation_id = o.id AND a.step = 'commit'
      WHERE o.due_at = '${stamp}'`,
  )) {
    if (seconds !== "" && Number(attempt) < (first.get(operation)?.attempt ?? Number.POSITIVE_INFINITY))
      first.set(operation, { attempt: Number(attempt), seconds: Number(seconds) });
  }
  const delays = [...first.values()].map((one) => one.seconds);
  return {
    prepared,
    due: stamp,
    operationStates: Object.fromEntries(counts.map(([state, count]) => [state, Number(count)])),
    claimDelaySeconds: summary(delays),
  };
}

async function allPhases(world, sizes) {
  const phases = [];
  log(`idle ${sizes.idle} s`);
  phases.push(await phase(world, "idle", () => sleep(sizes.idle * 1000)));
  log(`steady load ${sizes.steady} s at ${PER_MINUTE} posts a minute`);
  phases.push(
    await phase(world, "steady", () => ask(world.loader, { cmd: "steady", seconds: sizes.steady })),
  );
  // Prepared outside the measurement, with room for the preparation to finish before the minute they are due.
  const due = new Date(Math.ceil((Date.now() + 150_000 + sizes.burst * 150) / 60_000) * 60_000);
  log(`preparing ${sizes.burst} posts due at ${due.toISOString()}`);
  const prepared = await ask(world.loader, {
    cmd: "prepare",
    count: sizes.burst,
    localDue: due.toISOString().slice(0, 16),
  });
  await sleep(Math.max(0, due.getTime() - 20_000 - Date.now()));
  log("burst");
  phases.push(await phase(world, "burst", () => burstWork(world.database, due, prepared)));
  // No new load, only the reads of the API reader: whether autovacuum catches up on the burst's dead rows.
  log(`settle ${sizes.settle} s`);
  phases.push(await phase(world, "settle", () => sleep(sizes.settle * 1000)));
  return phases;
}

const describeRun = (settings, sizes) => ({
  machine: machine(),
  settings,
  sizes: { workspaces: WORKSPACES, perMinute: PER_MINUTE, readsPerSecond: READS_PER_SECOND, ...sizes },
});

async function main() {
  const sizes = {
    steady: wholeArgument(2, 600, "the steady seconds"),
    burst: wholeArgument(3, 500, "the burst size"),
    idle: wholeArgument(4, 120, "the idle seconds"),
    settle: wholeArgument(5, 300, "the settle seconds"),
  };
  assertAlone();
  const stackModule = await import("../e2e/support/stack.ts");
  const simulatorModule = await import("../e2e/fixtures/simulators.ts");
  const { files, stack } = await startStackFor(stackModule, simulatorModule);
  const children = [];
  try {
    const database = databaseOf(stackModule.composeInStack);
    log("pg_stat_statements: ALTER SYSTEM, restart postgres and the app");
    const settings = await enableStatements(stackModule.composeInStack, database.psql);
    await registerFounder("queue owner");
    const webhookToken = simulatorModule.simulators().discordWebhook.split("/").at(-1);
    const targets = await connectedWorkspaces(webhookToken, database.psql);
    log(`${targets.length} workspaces, each with its own Discord webhook`);

    const [reader, loader] = [await spawnChild("read"), await spawnChild("load")];
    children.push(reader, loader);
    for (const made of children)
      await ask(made, { cmd: "init", state: { cookie: session.cookies, targets } });
    await ask(reader, { cmd: "read" });
    const app = containerOf(stack.project, "shoutory");
    const databaseContainer = containerOf(stack.project, "postgres");
    const world = { database, reader, loader, app, databaseContainer };
    const phases = await allPhases(world, sizes);
    const api = await ask(reader, { cmd: "report" });
    process.stdout.write(`${JSON.stringify({ ...describeRun(settings, sizes), phases, api })}\n`);
  } finally {
    for (const made of children) made.kill();
    stack.down();
    simulatorModule.removeSimulatorFiles(files);
  }
}

if (process.argv[2] === "--child") child(process.argv[3]);
else if (process.argv[1] === SELF) await main();
