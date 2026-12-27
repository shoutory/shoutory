import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAppPool } from "@shoutory/db/pool";
import { cloneTemplate, createRoleLogin, readTestEnv, withAdminClient } from "@shoutory/db/testing";
import { createRegistry } from "@shoutory/provider-sdk/registry";
import { createFixtureAdapter } from "@shoutory/testkit/fixture-provider/adapter";
import { fixtureManifest } from "@shoutory/testkit/fixture-provider/manifest";
import { startFixtureSimulator } from "@shoutory/testkit/fixture-provider/simulator";
import { expect, inject, vi } from "vitest";
import { createBoss } from "../../src/jobs/boss.js";
import { createLedgerTick } from "../../src/jobs/ledger/tick.js";
import { runTurn } from "../../src/jobs/ledger/turn.js";
import { createLogger } from "../../src/logging/logger.js";
import { main, type Started } from "../../src/main.js";
import { createFsDriver } from "../../src/storage/fs-driver.js";
import { ledgerCredentials } from "./ledger-credentials.js";
import { connectThrough, seedDueTarget, seedWorkspace } from "./ledger-seed.js";
import { marksFault, provider } from "./restore-mocks.js";

// An instance as an operator runs it: the real process on its own database, ledger folder and media folder, and a
// backup of the database that can be put back while storage goes on.

const testEnv = readTestEnv();
type Client = Parameters<Parameters<typeof withAdminClient>[2]>[0];
type Role = "api" | "worker";
type ThreadParts = Parameters<typeof seedDueTarget>[4];

export const ORIGIN = "https://app.example.test";
export const PEPPER = "ledger-test-pepper-0123456789abcdef";
const REACTION_MS = 25_000;
const logger = createLogger({ secrets: [], stream: { write: () => undefined } });

const freePort = (): Promise<number> =>
  new Promise((done) => {
    const probe = createServer();
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      probe.close(() => done(typeof address === "object" && address ? address.port : 0));
    });
  });

function captured() {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out,
    err,
    io: { stdout: (line: string) => void out.push(line), stderr: (line: string) => void err.push(line) },
  };
}

// A start or a log line that names the restore: what an operator would read.
const namesRestore = (out: readonly string[], err: readonly string[]): boolean =>
  err.some((line) => /restore/i.test(line)) ||
  out.some((line) => /"level":"?(warn|error|fatal|40|50|60)/.test(line) && /restore/i.test(line));

const superuser = <T>(run: (client: Client) => Promise<T>) => withAdminClient(testEnv, "postgres", run);

// A template copy carries every row and sequence, as a dump does; it needs the source to have no connection.
async function copyDatabase(from: string, to: string): Promise<void> {
  await superuser(async (client) => {
    await client.query(`DROP DATABASE IF EXISTS "${to}" WITH (FORCE)`);
    await client.query(
      "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()",
      [from],
    );
    await client.query(`CREATE DATABASE "${to}" OWNER shoutory_owner TEMPLATE "${from}"`);
  });
}

async function instanceParts() {
  const database = await cloneTemplate(testEnv, inject("shoutoryTemplate"));
  const root = await mkdtemp(join(tmpdir(), "shoutory-restore-"));
  // Every create call that reaches the provider: the simulator itself ignores a repeated idempotency key, which a real
  // provider often does not.
  const creates = { count: 0 };
  const simulator = await startFixtureSimulator({
    before: (route) => {
      if (route === "POST /v1/posts") creates.count += 1;
    },
  });
  provider.url = simulator.url;
  const logins = {
    app: await createRoleLogin(testEnv, "app"),
    worker: await createRoleLogin(testEnv, "worker"),
    auth: await createRoleLogin(testEnv, "auth"),
  };
  const dirs = { media: join(root, "data"), ledger: join(root, "ledger"), scratch: join(root, "scratch") };
  await Promise.all(Object.values(dirs).map((dir) => mkdir(dir, { recursive: true })));
  const extra: Record<string, string> = {};
  return { database, root, simulator, creates, logins, dirs, extra };
}
type Parts = Awaited<ReturnType<typeof instanceParts>>;

function environment(parts: Parts, role: Role, port: number): NodeJS.ProcessEnv {
  const url = (login: "app" | "worker" | "auth") => parts.logins[login].url(parts.database.name);
  return {
    TZ: "UTC",
    SHOUTORY_ACTIVE_KEY_ID: "k1",
    SHOUTORY_KEK_K1: Buffer.alloc(32, 1).toString("base64"),
    SHOUTORY_HMAC_PEPPER: PEPPER,
    SHOUTORY_SESSION_SECRET: "session-for-restore-tests-0123456789",
    SHOUTORY_PUBLIC_ORIGIN: ORIGIN,
    SHOUTORY_HOST: "127.0.0.1",
    SHOUTORY_PORT: String(port),
    // A worker alone answers on this one, and several run beside each other here.
    SHOUTORY_WORKER_HEALTH_PORT: String(port),
    SHOUTORY_ROLE: role,
    SHOUTORY_DATA_DIR: parts.dirs.media,
    SHOUTORY_LEDGER_DIR: parts.dirs.ledger,
    SHOUTORY_SCRATCH_DIR: parts.dirs.scratch,
    SHOUTORY_DATABASE_URL_APP: url("app"),
    SHOUTORY_DATABASE_URL_WORKER: url("worker"),
    SHOUTORY_DATABASE_URL_AUTH: url("auth"),
    ...parts.extra,
  };
}

/** A `shoutory` command as an operator runs it on the server. */
async function command(parts: Parts, argv: readonly string[]) {
  const seen = captured();
  // The console holds the owner address too; no process that serves or works is given it.
  const env = {
    ...environment(parts, "worker", 1),
    SHOUTORY_DATABASE_URL_OWNER: parts.database.url("owner"),
  };
  const result = await main(argv, env, seen.io);
  return { exitCode: "exitCode" in result ? result.exitCode : -1, out: seen.out, err: seen.err };
}

const restoreInstance = (parts: Parts) => command(parts, ["restore"]);

// A start that waits for something (a readable store, a finished restore) has not returned yet, so the handle is a
// promise, and stopping it first releases what it waits for.
function startProcess(parts: Parts, role: Role) {
  const seen = captured();
  let result: Started | undefined;
  let port = 0;
  const started = (async () => {
    port = await freePort();
    result = await main([], environment(parts, role, port), seen.io);
    return result;
  })();
  return {
    started,
    out: seen.out,
    err: seen.err,
    url: () => `http://127.0.0.1:${port}`,
    saysRestore: () => namesRestore(seen.out, seen.err),
    refusedToStart: () => result !== undefined && "exitCode" in result,
    stop: once(async () => {
      marksFault.now = undefined;
      if (result === undefined && (await stillWaiting(started))) await restoreInstance(parts);
      const running = await started;
      if ("worker" in running) await running.worker.close();
      if ("server" in running) await running.server.close();
    }),
  };
}
export type Running = ReturnType<typeof startProcess>;

function once(run: () => Promise<void>): () => Promise<void> {
  let ran: Promise<void> | undefined;
  return () => {
    ran ??= run();
    return ran;
  };
}

// A bound, not a pause: a start that has not returned by now is held by the gate, which `restore` opens.
const RELEASE_MS = 8_000;
async function stillWaiting(started: Promise<Started>): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const bound = new Promise<boolean>((done) => {
    timer = setTimeout(() => done(true), RELEASE_MS);
  });
  try {
    return await Promise.race([started.then(() => false), bound]);
  } finally {
    clearTimeout(timer);
  }
}

type Sends = Omit<Parameters<typeof runTurn>[0], "queue" | "owner" | "closing"> & {
  readonly boss: Parameters<typeof createLedgerTick>[0]["boss"];
};

async function withPublishing<T>(parts: Parts, run: (sends: Sends) => Promise<T>): Promise<T> {
  const url = parts.logins.worker.url(parts.database.name);
  const pool = createAppPool(url, () => undefined);
  const boss = createBoss(url, () => undefined);
  await boss.start();
  const registry = createRegistry([fixtureManifest]);
  const adapters = { fixture: createFixtureAdapter({ baseUrl: parts.simulator.url }) };
  const fetchFor = () => fetch;
  const credentials = ledgerCredentials(pool, { registry, adapters, fetchFor });
  try {
    return await run({ pool, boss, logger, registry, adapters, fetchFor, credentials });
  } finally {
    await boss.stop({ graceful: true });
    await pool.end();
  }
}

const turnOf = (sends: Sends) =>
  runTurn({
    ...sends,
    queue: "publish.fixture",
    owner: "restore-world",
    closing: new AbortController().signal,
  });

/** One admission and every publish turn it leaves, the product's own code, with nothing running in between. */
const publishPass = (parts: Parts) =>
  withPublishing(parts, async (sends) => {
    await createLedgerTick(sends).tick();
    for (let turn = 0; turn < 20; turn++) {
      if ((await turnOf(sends)).kind === "idle") return;
    }
    throw new Error("the publish queue did not empty");
  });

/** One admission and one publish turn: a thread is left with its first part out. */
const publishOne = (parts: Parts) =>
  withPublishing(parts, async (sends) => {
    await createLedgerTick(sends).tick();
    await turnOf(sends);
  });

function seeding(parts: Parts, admin: <T>(run: (client: Client) => Promise<T>) => Promise<T>) {
  return {
    workspace: () => admin((client) => seedWorkspace(client)),
    /** A scheduled post due `seconds` from now (negative: already due); returns its variant. */
    async post(workspace: string, seconds: number, thread?: ThreadParts): Promise<string> {
      const pool = createAppPool(parts.logins.worker.url(parts.database.name), () => undefined);
      connectThrough(pool);
      try {
        return await admin((client) => seedDueTarget(client, workspace, -seconds, "fixture", thread));
      } finally {
        await pool.end();
      }
    },
  };
}

async function removeInstance(parts: Parts): Promise<void> {
  await parts.simulator.close();
  await superuser((client) => client.query(`DROP DATABASE IF EXISTS "${parts.database.name}_dump"`));
  await parts.database.drop();
  await Promise.all(Object.values(parts.logins).map((login) => login.drop()));
  await rm(parts.root, { recursive: true, force: true });
}

export async function restoreInstanceWorld(env: Record<string, string> = {}) {
  const parts = await instanceParts();
  Object.assign(parts.extra, env);
  const processes: Running[] = [];
  const start = (role: Role) => {
    const running = startProcess(parts, role);
    processes.push(running);
    return running;
  };
  const { name } = parts.database;
  const admin = <T>(run: (client: Client) => Promise<T>) => withAdminClient(testEnv, name, run);
  const rows = (sql: string, params: unknown[] = []) =>
    admin(async (client) => (await client.query(sql, params)).rows as Record<string, unknown>[]);
  const sends = () => parts.creates.count;
  return {
    database: name,
    dirs: parts.dirs,
    admin,
    rows,
    sends,
    seed: seeding(parts, admin),
    workerUrl: () => parts.logins.worker.url(name),
    appUrl: () => parts.logins.app.url(name),
    start,
    restore: () => restoreInstance(parts),
    command: (argv: readonly string[]) => command(parts, argv),
    /** Changes the environment of every process started from here on. */
    env: (changed: Record<string, string>) => void Object.assign(parts.extra, changed),
    publishPass: () => publishPass(parts),
    publishOne: () => publishOne(parts),
    admit: () => withPublishing(parts, (running) => createLedgerTick(running).tick()),
    backup: () => copyDatabase(name, `${name}_dump`),
    putBack: () => copyDatabase(`${name}_dump`, name),
    async close(): Promise<void> {
      await Promise.all(processes.map((running) => running.stop()));
      await removeInstance(parts);
    },
  };
}
export type World = Awaited<ReturnType<typeof restoreInstanceWorld>>;

export const eventually = <T>(check: () => T | Promise<T>) =>
  vi.waitFor(check, { timeout: REACTION_MS, interval: 100 });

/** Waits until a started worker did something a person could see: a send, a refusal to start, or a word about it. */
export async function reaction(world: World, running: Running, sendsBefore: number): Promise<void> {
  await eventually(() => {
    if (world.sends() > sendsBefore || running.saysRestore() || running.refusedToStart()) return;
    throw new Error("the worker has neither sent nor said anything");
  });
}

const beatsOf = async (world: World) =>
  (await world.rows("SELECT worker_id FROM app.worker_heartbeats ORDER BY worker_id")).map(
    (row) => row.worker_id,
  );

/**
 * Starts a worker on a copy that must not be used. It says so and is still waiting two reads of the marks later, with
 * nothing sent and itself never shown alive: a worker that only says it and goes on fails here.
 */
export async function startsAndStaysShut(world: World): Promise<Running> {
  const [sends, beats] = [world.sends(), await beatsOf(world)];
  const worker = world.start("worker");
  await reaction(world, worker, sends);
  expect(world.sends()).toBe(sends);
  const reads = marksFault.reads;
  await eventually(() => expect(marksFault.reads).toBeGreaterThanOrEqual(reads + 2));
  expect([world.sends(), await beatsOf(world), worker.saysRestore()]).toEqual([sends, beats, true]);
  return worker;
}

/** The live instance goes on for a while: a worker starts, sends what is due (`sends` creates in all) and stops. */
export async function runLive(world: World, sends = world.sends()): Promise<void> {
  const running = world.start("worker");
  await running.started;
  await eventually(() => {
    if (world.sends() < sends) throw new Error(`${world.sends()} of ${sends} creates so far`);
  });
  await running.stop();
}

export const unique = (): string => randomUUID().slice(0, 8);

/** A worker relays everything waiting in the outbox of the live instance, then stops. */
export async function relayAll(world: World): Promise<void> {
  const running = world.start("worker");
  await running.started;
  await eventually(async () => {
    const waiting = await world.rows(
      "SELECT type FROM app.outbox WHERE dispatched_at IS NULL AND dead_at IS NULL",
    );
    if (waiting.length > 0) throw new Error(`not relayed yet: ${waiting.map((row) => row.type).join(", ")}`);
  });
  await running.stop();
}

/** The text of every object the ledger folder holds under a prefix. */
export async function ledgerObjects(world: World, prefix: string): Promise<string[]> {
  const store = createFsDriver(world.dirs.ledger);
  const { keys } = await store.list(prefix);
  return Promise.all(keys.map(async (key) => new Response((await store.get(key)) as ReadableStream).text()));
}
