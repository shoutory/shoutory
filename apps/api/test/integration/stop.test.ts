import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { SealedSecret } from "@shoutory/core/crypto";
import { createAppPool } from "@shoutory/db/pool";
import { cloneTemplate, readTestEnv, type TestDatabase, withAdminClient } from "@shoutory/db/testing";
import { createMastodonAdapter } from "@shoutory/provider-mastodon/adapter";
import { mastodonManifest } from "@shoutory/provider-mastodon/manifest";
import { startMastodonSimulator } from "@shoutory/provider-mastodon/simulator";
import type { ProviderAdapter } from "@shoutory/provider-sdk/adapter";
import { createRegistry } from "@shoutory/provider-sdk/registry";
import { createFixtureAdapter } from "@shoutory/testkit/fixture-provider/adapter";
import { fixtureManifest } from "@shoutory/testkit/fixture-provider/manifest";
import { startFixtureSimulator } from "@shoutory/testkit/fixture-provider/simulator";
import { afterAll, beforeAll, describe, expect, inject, it, onTestFinished, vi } from "vitest";
import { createBoss } from "../../src/jobs/boss.js";
import { runTurn } from "../../src/jobs/ledger/turn.js";
import { startWorker, type WorkerOptions } from "../../src/jobs/worker.js";
import { createLogger } from "../../src/logging/logger.js";
import { drain } from "../../src/shutdown.js";
import { createFsDriver } from "../../src/storage/fs-driver.js";
import { cuttable } from "../support/cut-link.js";
import { connectChannel, ledgerCredentials, ledgerKeys } from "../support/ledger-credentials.js";
import {
  authPool,
  called,
  holdFirst,
  opOf,
  plant,
  rows,
  useDispatchEnv,
  workerPool,
  workerUrl,
} from "../support/ledger-dispatch-env.js";
import { pinMedia } from "../support/ledger-media.js";
import { connectThrough, seedDueTarget, seedWorkspace } from "../support/ledger-seed.js";

// A stop, as the process makes it: the real drain around the real worker, with the limits the process runs with.
// A row clones a database and starts a worker, and a drain that gives up takes its whole limit.
vi.setConfig({ testTimeout: 40_000 });

const env = readTestEnv();
const PEPPER = "ledger-test-pepper-0123456789abcdef";
const quiet = createLogger({ secrets: [], stream: { write: () => undefined } });
const mail = { keys: ledgerKeys, pepper: new SealedSecret(PEPPER) };

// A one-time signal a test waits for.
function signal() {
  let settle: () => void = () => undefined;
  const settled = new Promise<void>((resolve) => {
    settle = resolve;
  });
  return { settle, settled };
}

// Every call waits here until the test opens it; `reached` settles when the expected number of calls wait.
function gate(expected = 1) {
  const [arrived, opened] = [signal(), signal()];
  const seen = { calls: 0 };
  const pass = async () => {
    seen.calls += 1;
    if (seen.calls === expected) arrived.settle();
    await opened.settled;
  };
  return { seen, pass, open: opened.settle, reached: arrived.settled };
}
type Gate = ReturnType<typeof gate>;

const within = (promise: Promise<unknown>, what: string) =>
  Promise.race([
    promise,
    delay(15_000, undefined, { ref: false }).then(() => {
      throw new Error(what);
    }),
  ]);

function running(worker: Awaited<ReturnType<typeof startWorker>>) {
  let closing: Promise<void> | undefined;
  const close = () => {
    closing ??= worker.close();
    return closing;
  };
  return { close, stop: () => drain(close) };
}

async function scratch() {
  const root = await mkdtemp(join(tmpdir(), "shoutory-stop-"));
  await mkdir(join(root, "store"));
  return {
    media: { storage: createFsDriver(join(root, "store")), scratchDir: join(root, "scratch") },
    remove: () => rm(root, { recursive: true, force: true }),
  };
}

const adminOf =
  (db: TestDatabase) =>
  <T>(run: Parameters<typeof withAdminClient<T>>[2]) =>
    withAdminClient(env, db.name, run);

// What a row plants in its database, through the services a connect and a job use.
function seeds(db: TestDatabase, workspace: string) {
  const connected = (account: string) =>
    connectChannel(db.pool("worker"), { workspace, provider: "fixture", account });
  // A channel whose access token has passed and can be refreshed.
  const refreshable = async (account: string) => {
    const made = await ledgerCredentials(db.pool("worker")).connect({
      principal: { principalKind: "job", principalId: crypto.randomUUID(), workspaceIds: [workspace] },
      workspaceId: workspace,
      identity: {
        providerId: "fixture",
        accountKind: "profile",
        providerAccountId: account,
        displayName: account,
      },
      tokens: { access_token: `access-${account}`, refresh_token: `refresh-${account}` },
      accessExpiresAt: new Date(Date.now() - 1_000),
      snapshot: { manifestDigest: "d", apiVersion: "v1", sunsetAt: null, capabilities: [], limits: {} },
      audit: { requestId: `stop-${account}`, ipHmac: null },
    });
    return made.channelId;
  };
  // Queued before the worker starts, so its first fetch of the queue takes it.
  const queued = async (name: string) => {
    const boss = createBoss(db.url("worker"), () => undefined);
    await boss.start();
    await boss.send(name, {});
    await boss.stop({ graceful: true });
  };
  const operations = () =>
    adminOf(db)(
      async (client) =>
        (await client.query("SELECT variant_id, state, effect FROM app.operations ORDER BY created_at")).rows,
    );
  return { connected, refreshable, queued, operations };
}

// One database, one workspace and one simulated network for one row; all of it goes when the row ends.
async function world() {
  const db = await cloneTemplate(env, inject("shoutoryTemplate"));
  const files = await scratch();
  const sim = await startFixtureSimulator();
  const admin = adminOf(db);
  const workspace = await admin(seedWorkspace);
  connectThrough(db.pool("worker"));
  const workers: ReturnType<typeof running>[] = [];
  const gates: Gate[] = [];
  const after: (() => Promise<unknown>)[] = [];
  onTestFinished(async () => {
    for (const one of gates) one.open();
    for (const worker of workers) await worker.close().catch(() => undefined);
    for (const step of after) await step();
    await sim.close();
    await db.drop();
    await files.remove();
  });
  const adapters = (over: Partial<ProviderAdapter> = {}) => ({
    fixture: { ...createFixtureAdapter({ baseUrl: sim.url }), ...over },
  });
  const start = async (over: Partial<WorkerOptions> = {}) => {
    const defaults: WorkerOptions = {
      connectionString: db.url("worker"),
      pool: db.pool("worker"),
      authPool: db.pool("auth"),
      logger: quiet,
      role: "worker",
      media: files.media,
      ledger: files.media.storage,
      mail,
      registry: createRegistry([fixtureManifest]),
      adapters: adapters(),
      fetchFor: () => fetch,
      ledgerIntervalMs: 200,
    };
    const worker = running(await startWorker({ ...defaults, ...over }));
    workers.push(worker);
    return worker;
  };
  const held = (expected?: number) => {
    const one = gate(expected);
    gates.push(one);
    return one;
  };
  return { db, admin, workspace, sim, after, adapters, start, held, ...seeds(db, workspace) };
}
type World = Awaited<ReturnType<typeof world>>;

const refreshing =
  (at: Gate): NonNullable<ProviderAdapter["refresh"]> =>
  async () => {
    await at.pass();
    return {
      ok: true,
      effect: "none",
      credential: {
        accessToken: new SealedSecret("access-new"),
        refreshToken: new SealedSecret("refresh-new"),
        expiresInSeconds: 3_600,
      },
    };
  };

// The provider has made the post and its answer is on the way.
const answerHeld =
  (at: Gate): typeof fetch =>
  async (input, init) => {
    const answer = await fetch(input, init);
    if (init?.method === "POST" && String(input).endsWith("/v1/posts")) await at.pass();
    return answer;
  };

describe("a stop waits for what is in flight", () => {
  // SECURITY FLOOR
  it("a SIGTERM during a provider call held over 10 s and during a token refresh claims nothing new and saves both answers", async () => {
    const w = await world();
    const [publish, refresh] = [w.held(), w.held()];
    const channel = await w.refreshable("stop-refresh");
    const variant = await w.admin((client) => seedDueTarget(client, w.workspace));
    await w.queued("credential_refresh");
    const worker = await w.start({
      fetchFor: () => answerHeld(publish),
      adapters: w.adapters({ refresh: refreshing(refresh) }),
    });
    await within(Promise.all([publish.reached, refresh.reached]), "both calls were never in flight");
    const stopped = worker.stop();
    await w.admin((client) => seedDueTarget(client, w.workspace));
    // Longer than the 10 seconds the loops and the queue waited: the length is the behaviour under test.
    await delay(10_500);
    publish.open();
    refresh.open();
    expect(await stopped).toEqual({ code: 0 });
    expect(await w.operations()).toEqual([{ variant_id: variant, state: "published", effect: "confirmed" }]);
    const saved = await w.admin((client) =>
      client.query("SELECT generation FROM app.channel_credentials WHERE channel_id = $1", [channel]),
    );
    expect(saved.rows).toEqual([{ generation: 2 }]);
    expect(w.sim.effects()).toBe(1);
  });

  // SECURITY FLOOR
  it("an answer that arrives while the database is away during a stop is written before the pools close", async () => {
    const w = await world();
    const publish = w.held();
    const link = await cuttable(w.db.url("worker"));
    const pool = createAppPool(link.url, () => undefined);
    w.after.push(async () => {
      await pool.end();
      await link.close();
    });
    const refused = signal();
    const write = (line: string) => void (line.includes("a provider's answer") && refused.settle());
    const logger = createLogger({ secrets: [], stream: { write } });
    await w.admin((client) => seedDueTarget(client, w.workspace));
    const worker = await w.start({ pool, logger, fetchFor: () => answerHeld(publish) });
    await within(publish.reached, "the post was never sent");
    const stopped = worker.stop();
    link.cut();
    publish.open();
    await within(refused.settled, "the write of the answer never met the cut database");
    link.mend();
    expect(await stopped).toEqual({ code: 0 });
    expect(await w.operations()).toMatchObject([{ state: "published", effect: "confirmed" }]);
  });
});

interface Between {
  readonly calls: number;
  readonly job?: string;
  readonly seed: (w: World) => Promise<unknown>;
  readonly adapter: (at: Gate) => Partial<ProviderAdapter>;
}
const BETWEEN: [string, Between][] = [
  [
    "token refreshes",
    {
      calls: 1,
      job: "credential_refresh",
      seed: async (w) => [await w.refreshable("one"), await w.refreshable("two")],
      adapter: (at) => ({ refresh: refreshing(at) }),
    },
  ],
  [
    // Five checks wait on the network at once; the sixth channel is the one a stop must leave.
    "channel checks",
    {
      calls: 5,
      job: "channel_check",
      seed: async (w) => {
        for (let n = 0; n < 6; n++) await w.connected(`checked-${n}`);
      },
      adapter: (at) => ({
        inspect: async () => {
          await at.pass();
          return { ok: true, effect: "none", health: "ok" };
        },
      }),
    },
  ],
  [
    "token revocations",
    {
      calls: 1,
      seed: async (w) => {
        await w.connected("revoked-one");
        await w.connected("revoked-two");
        await w.admin((client) =>
          client.query(
            "UPDATE app.channel_credentials SET state = 'revoking', revoking_since = now() - interval '1 hour'",
          ),
        );
      },
      adapter: (at) => ({ revoke: () => at.pass() }),
    },
  ],
];

// The deciding statement of an admission batch reads a table, so it waits for whoever locks that table.
const HOLD_ADMISSION = [
  "CREATE TABLE app.test_gate ()",
  "GRANT SELECT ON app.test_gate TO PUBLIC",
  `CREATE FUNCTION app.test_wait() RETURNS trigger LANGUAGE plpgsql AS
     $$ BEGIN PERFORM 1 FROM app.test_gate; RETURN NULL; END $$`,
  "GRANT EXECUTE ON FUNCTION app.test_wait() TO PUBLIC",
  "CREATE TRIGGER test_wait AFTER INSERT ON app.operations FOR EACH STATEMENT EXECUTE FUNCTION app.test_wait()",
];
const WAITING = "SELECT 1 FROM pg_locks WHERE relation = 'app.test_gate'::regclass AND NOT granted";

describe("a stop claims nothing more", () => {
  // SECURITY FLOOR
  it.each(BETWEEN)("between two %s it starts no further call", async (_name, row) => {
    const w = await world();
    const at = w.held(row.calls);
    await row.seed(w);
    if (row.job !== undefined) await w.queued(row.job);
    const worker = await w.start({ adapters: w.adapters(row.adapter(at)) });
    await within(at.reached, "the first calls were never made");
    const stopped = worker.stop();
    at.open();
    expect(await stopped).toEqual({ code: 0 });
    expect(at.seen.calls).toBe(row.calls);
  });

  // SECURITY FLOOR
  it("during an admission batch it admits no further batch", async () => {
    const w = await world();
    await w.admin(async (client) => {
      // One more than a batch holds.
      for (let n = 0; n < 101; n++) await seedDueTarget(client, w.workspace);
      for (const statement of HOLD_ADMISSION) await client.query(statement);
    });
    const { outcome } = await w.admin(async (holder) => {
      await holder.query("BEGIN");
      await holder.query("LOCK TABLE app.test_gate IN ACCESS EXCLUSIVE MODE");
      const worker = await w.start({ adapters: {} });
      await vi.waitFor(async () => expect((await holder.query(WAITING)).rowCount).toBe(1), {
        timeout: 15_000,
        interval: 25,
      });
      const stopping = worker.stop();
      await holder.query("COMMIT");
      return { outcome: await stopping };
    });
    expect(outcome).toEqual({ code: 0 });
    expect(await w.operations()).toHaveLength(100);
  });
});

const manifest = { ...mastodonManifest, readBackGapSeconds: 1 };
const provider = {
  providerId: manifest.id,
  queueName: `publish.${manifest.id}`,
  reconcileQueue: `reconcile.${manifest.id}`,
  lease: 120,
};
const HOST = "media.example";
const registry = createRegistry([manifest]);
const adapters = { [manifest.id]: createMastodonAdapter() };
let network: Awaited<ReturnType<typeof startMastodonSimulator>>;
let files: Awaited<ReturnType<typeof scratch>>;

const toNetwork =
  (send: typeof fetch = fetch): typeof fetch =>
  (input, init) => {
    const url = new URL(String(input));
    return send(new URL(`${url.pathname}${url.search}`, network.url).href, init);
  };
const posted = () => network.requests.filter((r) => r.method === "POST" && r.path === "/api/v1/statuses");
async function videoPost(): Promise<string> {
  network.reset();
  const id = await plant(provider, { host: HOST, token: network.issueToken() });
  await pinMedia(files.media.storage, id, [{ stored: "mp4-bytes-1", mime: "video/mp4" }]);
  return id;
}
async function startOnNetwork(send?: typeof fetch) {
  const worker = running(
    await startWorker({
      connectionString: workerUrl(),
      pool: workerPool(),
      authPool: authPool(),
      logger: quiet,
      role: "worker",
      media: files.media,
      ledger: files.media.storage,
      mail,
      registry,
      adapters,
      fetchFor: () => toNetwork(send),
      ledgerIntervalMs: 200,
    }),
  );
  onTestFinished(() => worker.close().catch(() => undefined));
  return worker;
}
// The upload turn alone, which parks the video as processing and makes its poll due.
async function uploaded(id: string): Promise<void> {
  const fetchFor = () => toNetwork();
  await runTurn({
    pool: workerPool(),
    logger: quiet,
    registry,
    adapters,
    fetchFor,
    credentials: ledgerCredentials(workerPool(), { registry, adapters, fetchFor }),
    queue: provider.queueName,
    owner: "owner-stop",
    closing: new AbortController().signal,
    storage: files.media.storage,
  });
  expect(await opOf(id)).toMatchObject({ state: "processing" });
  await checkNow(id);
}
const reaches = (id: string, state: string) =>
  vi.waitFor(async () => expect((await opOf(id)).state).toBe(state), { timeout: 15_000, interval: 50 });
const checkNow = (id: string) =>
  rows("UPDATE app.operations SET next_check_at = now() WHERE id = $1 AND state = 'processing'", [id]);

describe("a stop between two steps of a publish", () => {
  useDispatchEnv();
  beforeAll(async () => {
    network = await startMastodonSimulator({ now: () => new Date() });
    files = await scratch();
  });
  afterAll(async () => {
    await network.close();
    await files.remove();
  });

  // SECURITY FLOOR
  it("while a poll finds the media ready it starts no commit; the post goes out once on the next start", async () => {
    const id = await videoPost();
    await uploaded(id);
    const polled = gate();
    onTestFinished(polled.open);
    const first = await startOnNetwork(async (input, init) => {
      if ((init?.method ?? "GET") === "GET" && String(input).includes("/api/v1/media/")) await polled.pass();
      return fetch(input, init);
    });
    await within(polled.reached, "the media was never polled");
    const stopped = first.stop();
    polled.open();
    expect(await stopped).toEqual({ code: 0 });
    expect(posted()).toEqual([]);
    expect(await opOf(id)).toMatchObject({ state: "processing" });
    await startOnNetwork();
    await reaches(id, "published");
    expect(posted()).toHaveLength(1);
  });

  // SECURITY FLOOR
  it("during an upload it aborts the upload and hands the post back; the next start sends it once", async () => {
    const id = await videoPost();
    const upload = holdFirst((url, method) => method === "POST" && url.endsWith("/api/v2/media"));
    onTestFinished(upload.release);
    const first = await startOnNetwork(upload.fetch);
    await called(upload);
    expect(await first.stop()).toEqual({ code: 0 });
    expect(await opOf(id)).toMatchObject({ state: "pending", effect: "none", open: 0 });
    await startOnNetwork();
    await reaches(id, "processing");
    await checkNow(id);
    await reaches(id, "published");
    expect(posted()).toHaveLength(1);
  });
});
