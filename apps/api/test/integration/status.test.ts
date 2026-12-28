import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SealedSecret } from "@shoutory/core/crypto";
import { EnvKeyProvider } from "@shoutory/core/keys";
import { type StorageDriver, StorageError } from "@shoutory/core/storage";
import { createAppPool } from "@shoutory/db/pool";
import {
  cloneTemplate,
  ensureOutboxLeaf,
  readTestEnv,
  type TestDatabase,
  withAdminClient,
} from "@shoutory/db/testing";
import type { Manifest } from "@shoutory/provider-sdk/manifest";
import { manifestSchema } from "@shoutory/provider-sdk/manifest";
import { fixtureOAuthManifest } from "@shoutory/testkit/fixture-oauth/manifest";
import { describe, expect, inject, it, vi } from "vitest";
import { createApp } from "../../src/app.js";
import { evaluateCauses } from "../../src/health/status.js";
import { createLogger } from "../../src/logging/logger.js";
import { createLedgerDriver } from "../../src/storage/driver.js";
import { testAuth } from "../support/auth.js";

const env = readTestEnv();
const REMOTE = { incoming: { socket: { remoteAddress: "192.0.2.1" } } };
const ORIGIN = "https://app.example.test";
const TOKEN = "status-token-for-tests-00000000000";
const keys = new EnvKeyProvider({
  SHOUTORY_ACTIVE_KEY_ID: "k1",
  SHOUTORY_KEK_K1: Buffer.alloc(32, 1).toString("base64"),
});

interface Options {
  readonly token?: string | undefined;
  readonly runsWorker?: boolean;
  readonly ledger?: StorageDriver;
  /** Networks of a made-up build; their adapters are never asked anything here. */
  readonly manifests?: readonly Manifest[];
}

const channelsOf = (manifests: readonly Manifest[]) =>
  ({
    providers: Object.fromEntries(manifests.map((manifest) => [manifest.id, { manifest, adapter: {} }])),
    fetch,
    pepper: new SealedSecret("status-pepper-for-tests-000000000"),
  }) as unknown as NonNullable<Parameters<typeof createApp>[0]["channels"]>;

type Admin = Parameters<Parameters<typeof withAdminClient>[2]>[0];

// One API over a database of its own, as fresh as an install before its worker has started.
async function instance(options: Options) {
  const db: TestDatabase = await cloneTemplate(env, inject("shoutoryTemplate"));
  const pool = createAppPool(db.url("app"), () => undefined);
  const lines: string[] = [];
  const logger = createLogger({ secrets: [], stream: { write: (line) => void lines.push(line) } });
  const auth = testAuth(pool, keys, logger, ORIGIN);
  const token = "token" in options ? options.token : TOKEN;
  const app = createApp({
    publicOrigin: ORIGIN,
    trustedProxies: [],
    pool,
    keys,
    logger,
    auth,
    ...(token === undefined ? {} : { statusToken: new SealedSecret(token) }),
    ...(options.runsWorker === undefined ? {} : { runsWorker: options.runsWorker }),
    ...(options.ledger === undefined ? {} : { ledger: options.ledger }),
    ...(options.manifests === undefined ? {} : { channels: channelsOf(options.manifests) }),
  });
  const get = (path: string, bearer?: string) => {
    const headers: Record<string, string> = bearer ? { authorization: `Bearer ${bearer}` } : {};
    return Promise.resolve(app.request(path, { headers }, REMOTE));
  };
  // What a monitor reads: the status code, and the causes in the body.
  const report = async () => {
    const answer = await get("/statusz", TOKEN);
    return [answer.status, ((await answer.json()) as { data: { causes: unknown[] } }).data.causes];
  };
  const admin = <T>(run: (client: Admin) => Promise<T>) => withAdminClient(env, db.name, run);
  const beat = (id = "status-worker-1") =>
    db.pool("worker").query("SELECT app.copy_report($1, 'worker', NULL, NULL, false, NULL, NULL)", [id]);
  const close = async () => {
    await pool.end();
    await db.drop();
  };
  return { db, pool, logger, auth, lines, get, report, admin, beat, close };
}
type Instance = Awaited<ReturnType<typeof instance>>;

async function withInstance(options: Options, run: (one: Instance) => Promise<void>): Promise<void> {
  const one = await instance(options);
  try {
    await run(one);
  } finally {
    await one.close();
  }
}

// The event is planted in the past, which just after 00:00 UTC is a day the template has no leaf for: the leaf of
// that day is created first, under the name ensure_partitions gives it.
const lateEvent = async (one: Instance, seconds: number) => {
  const at = new Date(Date.now() - seconds * 1000);
  await one.admin(async (a) => {
    await ensureOutboxLeaf(a, at);
    await a.query(
      "INSERT INTO app.outbox (id, created_at, type, payload) VALUES (uuidv7(), $1, 'test.event', '{}')",
      [at],
    );
  });
};

// A job that has been due for five minutes and that nothing has taken.
const heldJob = async (one: Instance, queue: string) => {
  const owner = one.db.pool("owner");
  await owner.query('SELECT pgboss.create_queue($1, \'{"policy":"standard"}\')', [queue]);
  await owner.query(
    "INSERT INTO pgboss.job (name, start_after) VALUES ($1, now() - interval '300 seconds')",
    [queue],
  );
};

const stale = (one: Instance, age: string) =>
  one.admin((a) => a.query(`UPDATE app.worker_heartbeats SET seen_at = now() - interval '${age}'`));

describe("a stopped worker", () => {
  it("leaves every API ready, and /statusz names it", async () => {
    await withInstance({}, async (one) => {
      expect((await one.get("/readyz")).status).toBe(200);
      expect(await one.report()).toEqual([503, [{ cause: "no_worker" }]]);
    });
  });

  it("leaves an API ready whatever the outbox and the queues hold", async () => {
    await withInstance({}, async (one) => {
      await lateEvent(one, 90);
      await heldJob(one, "publish.status-fixture");
      expect((await one.get("/readyz")).status).toBe(200);
    });
  });
});

describe("the clock of /statusz", () => {
  it("is the database's, however far ahead the clock of the process is", async () => {
    // Faked before the app is built, which holds on to the clock it was given.
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 3_600_000 });
    try {
      await withInstance({}, async (one) => {
        await one.beat();
        expect(await one.report()).toEqual([200, []]);
        await evaluateCauses({ pool: one.pool, logger: one.logger, manifests: [] });
        await one.admin((a) =>
          a.query(
            `INSERT INTO app.worker_heartbeats (worker_id, role, seen_at)
             VALUES ('status-gone', 'worker', now() - interval '5 minutes')`,
          ),
        );
        // The answer stored a moment ago is still the one read.
        expect(await one.report()).toEqual([200, []]);
      });
    } finally {
      vi.useRealTimers();
    }
  });
});

const VANISHED = { cause: "copy_vanished", count: 1 };

type Planted = [string, (one: Instance) => Promise<unknown>, 200 | 503, (string | object)[]];

// The limits: outbox lag 60 s, job lag 120 s, worker stale at 90 s.
const FAULTS: Planted[] = [
  [
    "an undispatched event is older than 60 s",
    async (one) => {
      await one.beat();
      await lateEvent(one, 90);
    },
    503,
    ["outbox_lag"],
  ],
  [
    "the only worker's last beat is older than 90 s",
    async (one) => {
      await one.beat();
      await stale(one, "120 seconds");
    },
    503,
    ["no_worker", VANISHED],
  ],
  [
    "the queue library's schema is not installed",
    async (one) => {
      await one.beat();
      await one.db.pool("owner").query("DROP SCHEMA IF EXISTS pgboss CASCADE");
    },
    503,
    ["jobs_not_installed"],
  ],
  [
    "a publish job has been held past 120 s",
    async (one) => {
      await one.beat();
      await heldJob(one, "publish.status-fixture");
    },
    503,
    ["job_lag"],
  ],
  [
    "only a purge and the daily upkeep have been held",
    async (one) => {
      await one.beat();
      await heldJob(one, "purge");
      await heldJob(one, "purge_expired");
    },
    200,
    [],
  ],
  [
    "a fresh worker runs beside a dead one's stale row and an event 30 s old waits",
    async (one) => {
      await one.beat("status-worker-dead");
      await stale(one, "1 hour");
      await one.beat("status-worker-live");
      await lateEvent(one, 30);
    },
    503,
    [VANISHED],
  ],
];

describe("what /statusz names of the worker, the outbox and the queues", () => {
  it.each(FAULTS)("is reported when %s", async (_fault, plant, status, causes) => {
    await withInstance({}, async (one) => {
      await plant(one);
      const named = causes.map((cause) => (typeof cause === "string" ? { cause } : cause));
      expect(await one.report()).toEqual([status, named]);
    });
  });
});

describe("the partition runway", () => {
  it("is short with fewer than two future partitions of any time-partitioned table, and of no other", async () => {
    await withInstance({}, async (one) => {
      await one.beat();
      const owner = one.db.pool("owner");
      await owner.query("CREATE TABLE app.hash_fixture (id int NOT NULL) PARTITION BY HASH (id)");
      await owner.query(
        "CREATE TABLE app.partition_fixture (at timestamptz NOT NULL) PARTITION BY RANGE (at)",
      );
      const leaf = (name: string, from: string, to: string) =>
        owner.query(
          `CREATE TABLE app.${name} PARTITION OF app.partition_fixture FOR VALUES FROM ('${from}') TO ('${to}')`,
        );
      await leaf("partition_fixture_past", "2000-01-01", "2000-02-01");
      await leaf("partition_fixture_next", "2999-01-01", "2999-02-01");
      expect(await one.report()).toEqual([503, [{ cause: "partitions_short" }]]);
      expect((await one.get("/readyz")).status).toBe(200);
      await leaf("partition_fixture_after", "2999-02-01", "2999-03-01");
      expect(await one.report()).toEqual([200, []]);
    });
  });
});

// Written past the triggers, which are not what is under test: an organization whose deletion was asked that long ago,
// or one that stays and holds a workspace whose deletion was.
async function asked(a: Admin, name: string, ago: string, what: "organization" | "workspace") {
  const whole = what === "organization";
  const org = await a.query(
    `INSERT INTO app.organizations (name, slug, type, deletion_requested_at)
       VALUES ($1, $1, 'team', CASE WHEN $2::boolean THEN now() - $3::interval END) RETURNING id`,
    [name, whole, ago],
  );
  const workspace = await a.query(
    `INSERT INTO app.workspaces (organization_id, name, slug, deletion_requested_at, archived_at)
       VALUES ($1, $2, $2, now() - $3::interval, now() - $3::interval) RETURNING id`,
    [org.rows[0].id, `${name}-ws`, ago],
  );
  return [String(org.rows[0].id), String(workspace.rows[0].id)];
}

describe("a purge that does not finish", () => {
  it("is counted a day past its due time, once for its subject and with no subject named", async () => {
    await withInstance({}, async (one) => {
      await one.beat();
      const ids = await one.admin(async (a) => {
        await a.query("SET session_replication_role = replica");
        // Due 30 days after it was asked: the first two are past due by more than a day, the last by an hour.
        const late = await asked(a, "status-late", "31 days 1 hour", "workspace");
        const gone = await asked(a, "status-gone", "31 days 1 hour", "organization");
        const young = await asked(a, "status-young", "30 days 1 hour", "workspace");
        return [...late, ...gone, ...young];
      });
      expect(await one.report()).toEqual([503, [{ cause: "purge_overdue", count: 2 }]]);
      const body = await (await one.get("/statusz", TOKEN)).text();
      for (const id of ids) expect(body).not.toContain(id);
      expect(body).not.toContain("status-");
    });
  });
});

const BASE = manifestSchema.parse(fixtureOAuthManifest);
const inDays = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);
// The fixture network with one API version that ends in so many days, or with the whole network retiring then.
const ending = (days: number, what: "version" | "network"): Manifest => ({
  ...BASE,
  apiVersions: BASE.apiVersions.slice(0, 1).map(({ sunset: _, ...version }) => ({
    ...version,
    ...(what === "version" ? { sunset: inDays(days) } : {}),
  })),
  ...(what === "network" ? { sunset: inDays(days) } : {}),
});
const versionCause = (count: number) => ({ cause: "api_version_ending", provider_id: BASE.id, count });

describe("an API version that ends", () => {
  it.each([
    ["in 61 days", ending(61, "version"), []],
    ["in 60 days", ending(60, "version"), [versionCause(60)]],
    ["today", ending(0, "version"), [versionCause(0)]],
    ["a month ago", ending(-30, "version"), [versionCause(0)]],
    ["only with the whole network", ending(10, "network"), []],
  ])("%s is listed as it should be and alone rings nothing", async (_name, manifest, causes) => {
    await withInstance({ manifests: [manifest] }, async (one) => {
      await one.beat();
      expect(await one.report()).toEqual([200, causes]);
    });
  });

  it("is kept by a later evaluation of a copy, and another fault beside it rings", async () => {
    const manifests = [ending(30, "version")];
    await withInstance({ manifests }, async (one) => {
      await one.beat();
      await evaluateCauses({ pool: one.pool, logger: one.logger, manifests });
      await evaluateCauses({
        pool: one.pool,
        logger: one.logger,
        manifests,
        now: new Date(Date.now() + 61_000),
      });
      const alerted = one.lines.filter((line) => line.includes("operator_alert"));
      expect(alerted).toHaveLength(1);
      await lateEvent(one, 90);
      await one.admin((a) => a.query("UPDATE app.status_causes SET evaluated_at = NULL, claimed_at = NULL"));
      expect(await one.report()).toEqual([503, [{ cause: "outbox_lag" }, versionCause(30)]]);
    });
  });
});

describe("who /statusz answers", () => {
  it("has no such address while no token is set", async () => {
    await withInstance({ token: undefined }, async (one) => {
      expect((await one.get("/statusz")).status).toBe(404);
      expect((await one.get("/statusz", TOKEN)).status).toBe(404);
    });
  });

  it("refuses a caller without the token, counts its address and never logs the token", async () => {
    await withInstance({}, async (one) => {
      await one.beat();
      const spent = vi.spyOn(one.auth.throttle, "spendIp");
      expect((await one.get("/statusz")).status).toBe(401);
      expect((await one.get("/statusz", "status-token-for-tests-00000000001")).status).toBe(401);
      expect((await one.get("/statusz", TOKEN.slice(0, -1))).status).toBe(401);
      expect((await one.get("/statusz", TOKEN)).status).toBe(200);
      expect(spent).toHaveBeenCalledTimes(4);
      expect(spent).toHaveBeenLastCalledWith("ip", "192.0.2.1");
      expect(one.lines.join("\n")).not.toContain("status-token-for-tests");
    });
  });
});

describe("a process that also runs the worker", () => {
  it("is not ready until the job tables are installed, and an API alone is", async () => {
    await withInstance({ runsWorker: true }, async (one) => {
      expect((await one.get("/readyz")).status).toBe(200);
      await one.db.pool("owner").query("DROP SCHEMA IF EXISTS pgboss CASCADE");
      expect((await one.get("/readyz")).status).toBe(503);
      expect(one.lines.join("\n")).toContain('"cause":"jobs_not_installed"');
    });
    await withInstance({ runsWorker: false }, async (one) => {
      await one.db.pool("owner").query("DROP SCHEMA IF EXISTS pgboss CASCADE");
      expect((await one.get("/readyz")).status).toBe(200);
    });
  });
});

describe("/statusz and the restore records", () => {
  it("answers on a restored copy and names it, while every other address is refused", async () => {
    const root = await mkdtemp(join(tmpdir(), "status-ledger-"));
    const ledger = createLedgerDriver({ driver: "fs", dataDir: join(root, "data"), ledgerDir: root });
    try {
      await withInstance({ ledger }, async (one) => {
        await one.beat();
        expect(await one.report()).toEqual([200, []]);
        await one.admin((a) => a.query("UPDATE app.restore_state SET holding = true"));
        expect((await one.get("/readyz")).status).toBe(503);
        expect((await one.get("/api/v1/instance/signup")).status).toBe(503);
        expect(await one.report()).toEqual([503, [{ cause: "restored_copy" }]]);
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("names a ledger storage that cannot be read", async () => {
    const unreadable = {
      list: () => Promise.reject(new StorageError("failed")),
    } as unknown as StorageDriver;
    await withInstance({ ledger: unreadable }, async (one) => {
      await one.beat();
      expect(await one.report()).toEqual([503, [{ cause: "ledger_unreadable" }]]);
    });
  });
});
