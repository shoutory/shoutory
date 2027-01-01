import { tmpdir } from "node:os";
import { join } from "node:path";
import { SealedSecret } from "@shoutory/core/crypto";
import { EnvKeyProvider } from "@shoutory/core/keys";
import { withSystem } from "@shoutory/db/context/system";
import { createAppPool } from "@shoutory/db/pool";
import {
  cloneTemplate,
  ensureOutboxLeaf,
  readTestEnv,
  type TestDatabase,
  withAdminClient,
} from "@shoutory/db/testing";
import { createRegistry } from "@shoutory/provider-sdk/registry";
import { createFixtureAdapter } from "@shoutory/testkit/fixture-provider/adapter";
import { fixtureManifest } from "@shoutory/testkit/fixture-provider/manifest";
import { startFixtureSimulator } from "@shoutory/testkit/fixture-provider/simulator";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { statusReport } from "../../src/health/status.js";
import { createBoss } from "../../src/jobs/boss.js";
import { admitAndWake, createLedgerTick } from "../../src/jobs/ledger/tick.js";
import { runTurn } from "../../src/jobs/ledger/turn.js";
import { startWorker } from "../../src/jobs/worker.js";
import { createLogger } from "../../src/logging/logger.js";
import { createFsDriver } from "../../src/storage/fs-driver.js";
import { type Backlog, openBacklog } from "../support/ledger-backlog.js";
import { connectChannel, ledgerCredentials } from "../support/ledger-credentials.js";
import { connectThrough, seedDueTarget, seedWorkspace } from "../support/ledger-seed.js";

const env = readTestEnv();
const media = {
  storage: createFsDriver(join(tmpdir(), "shoutory-ledger-tick-unused")),
  scratchDir: join(tmpdir(), "shoutory-ledger-tick-scratch"),
};

let db: TestDatabase;
let ws: string;
const lines: string[] = [];
const logger = createLogger({ secrets: [], stream: { write: (line) => void lines.push(line) } });
const registry = createRegistry([fixtureManifest]);
const boss = () => createBoss(db.url("worker"), () => undefined);
const admin = <T>(run: Parameters<typeof withAdminClient<T>>[2]) => withAdminClient(env, db.name, run);
const jobs = async () =>
  Number(
    (
      await admin(async (a) =>
        a.query("SELECT count(*) AS n FROM pgboss.job WHERE name = 'publish.fixture' AND state = 'created'"),
      )
    ).rows[0].n,
  );
let simulator: Awaited<ReturnType<typeof startFixtureSimulator>>;
beforeAll(async () => {
  simulator = await startFixtureSimulator();
  db = await cloneTemplate(env, inject("shoutoryTemplate"));
  ws = await admin((a) => seedWorkspace(a));
  connectThrough(db.pool("worker"));
});
afterAll(async () => {
  await simulator.close();
  await db.drop();
});

describe("admission and its wake-up", () => {
  it("a rolled-back admission leaves no job, a committed one leaves one per queue, and a second wake-up is not stored", async () => {
    await admin(async (a) => void (await a.query("DELETE FROM pgboss.job WHERE name = 'publish.fixture'")));
    const queue = boss();
    await queue.start();
    try {
      await admin((a) => seedDueTarget(a, ws));
      await admin((a) => seedDueTarget(a, ws));
      const rolledBack = withSystem(db.pool("worker"), "ledger", async (tx) => {
        await admitAndWake(tx, queue, registry);
        throw new Error("roll back");
      });
      await expect(rolledBack).rejects.toThrow("roll back");
      expect(await jobs()).toBe(0);
      const { admitted } = await withSystem(db.pool("worker"), "ledger", (tx) =>
        admitAndWake(tx, queue, registry),
      );
      expect(admitted.length).toBe(2);
      expect(await jobs()).toBe(1);
      await admin((a) => seedDueTarget(a, ws));
      await withSystem(db.pool("worker"), "ledger", (tx) => admitAndWake(tx, queue, registry));
      expect(await jobs()).toBe(1);
    } finally {
      await queue.stop({ graceful: true });
    }
  });

  it("names a refused target once with its reason and wakes no queue for it", async () => {
    await admin(async (a) => void (await a.query("DELETE FROM pgboss.job WHERE name = 'publish.fixture'")));
    const queue = boss();
    await queue.start();
    try {
      const variant = await admin((a) => seedDueTarget(a, ws));
      const tick = createLedgerTick({
        pool: db.pool("worker"),
        boss: queue,
        registry,
        logger,
        credentials: credentials(),
      });
      await tick.tick();
      await admin(async (a) => {
        await a.query("DELETE FROM pgboss.job WHERE name = 'publish.fixture'");
        await a.query("UPDATE app.post_variants SET schedule_state = 'scheduled' WHERE id = $1", [variant]);
      });
      lines.length = 0;
      await tick.tick();
      await tick.tick();
      const named = lines.filter((line) => line.includes(variant));
      expect(named.length).toBe(1);
      expect(named[0]).toContain("target_in_flight");
      expect(named[0]).not.toContain("operations_target_key");
      expect(await jobs()).toBe(0);
    } finally {
      await queue.stop({ graceful: true });
    }
  });
});

const keys = new EnvKeyProvider({
  SHOUTORY_ACTIVE_KEY_ID: "k1",
  SHOUTORY_KEK_K1: Buffer.alloc(32, 1).toString("base64"),
});
const credentials = () => ledgerCredentials(db.pool("worker"));
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const operationsOf = async (variant: string) =>
  Number(
    (await admin((a) => a.query("SELECT count(*) AS n FROM app.operations WHERE variant_id = $1", [variant])))
      .rows[0].n,
  );

describe("the worker's ledger tick", () => {
  it("starts and admits with an empty capability snapshot table, and close() stops the tick", async () => {
    const before = await admin((a) => seedDueTarget(a, ws));
    // Connecting a channel records a snapshot; this row is about a worker that admits with none.
    await admin((a) => a.query("DELETE FROM app.channel_capability_snapshots"));
    const worker = await startWorker({
      connectionString: db.url("worker"),
      pool: db.pool("worker"),
      logger,
      media,
      ledger: media.storage,
      mail: {
        keys,
        pepper: new SealedSecret("ledger-tick-pepper-for-tests-0123456789"),
        smtpUrl: new SealedSecret("smtp://127.0.0.1:9"),
        from: "noreply@mail.example.test",
      },
      registry,
      ledgerIntervalMs: 50,
    });
    const snapshots = await admin((a) =>
      a.query("SELECT count(*)::int AS n FROM app.channel_capability_snapshots"),
    );
    expect(snapshots.rows[0].n).toBe(0);
    for (let tries = 0; tries < 100 && (await operationsOf(before)) === 0; tries++) await sleep(50);
    expect(await operationsOf(before)).toBe(1);
    await worker.close();
    const after = await admin((a) => seedDueTarget(a, ws));
    await sleep(400);
    expect(await operationsOf(after)).toBe(0);
  });
});

describe("the publish subscription", () => {
  it("dispatches an admitted target from the wake-up of its queue, for a provider that has an adapter", async () => {
    const wired = createRegistry([{ ...fixtureManifest, id: "subscribed" }]);
    const target = await admin((a) => seedDueTarget(a, ws, 30, "subscribed"));
    const worker = await startWorker({
      connectionString: db.url("worker"),
      pool: db.pool("worker"),
      logger,
      media,
      ledger: media.storage,
      mail: {
        keys,
        pepper: new SealedSecret("ledger-tick-pepper-for-tests-0123456789"),
        smtpUrl: new SealedSecret("smtp://127.0.0.1:9"),
        from: "noreply@mail.example.test",
      },
      registry: wired,
      adapters: { subscribed: createFixtureAdapter({ baseUrl: simulator.url }) },
      fetchFor: () => fetch,
      ledgerIntervalMs: 50,
    });
    try {
      const state = async () =>
        (await admin((a) => a.query("SELECT state FROM app.operations WHERE variant_id = $1", [target])))
          .rows[0]?.state;
      for (let tries = 0; tries < 200 && (await state()) !== "published"; tries++) await sleep(50);
      expect(await state()).toBe("published");
    } finally {
      await worker.close();
    }
  }, 30_000);
});

describe("a worker that starts with posts already due", () => {
  it("admits and sends them within a few seconds of the start, without waiting for the first interval", async () => {
    const wired = createRegistry([{ ...fixtureManifest, id: "startdue" }]);
    const target = await admin((a) => seedDueTarget(a, ws, 20, "startdue"));
    const [{ started }] = (await admin((a) => a.query("SELECT clock_timestamp() AS started"))).rows;
    const worker = await startWorker({
      connectionString: db.url("worker"),
      pool: db.pool("worker"),
      logger,
      media,
      ledger: media.storage,
      mail: {
        keys,
        pepper: new SealedSecret("ledger-tick-pepper-for-tests-0123456789"),
        smtpUrl: new SealedSecret("smtp://127.0.0.1:9"),
        from: "noreply@mail.example.test",
      },
      registry: wired,
      adapters: { startdue: createFixtureAdapter({ baseUrl: simulator.url }) },
      fetchFor: () => fetch,
      ledgerIntervalMs: 60_000,
    });
    try {
      const state = async () =>
        (await admin((a) => a.query("SELECT state FROM app.operations WHERE variant_id = $1", [target])))
          .rows[0]?.state;
      for (let tries = 0; tries < 200 && (await state()) !== "published"; tries++) await sleep(50);
      expect(await state()).toBe("published");
      const [{ seconds }] = (
        await admin((a) =>
          a.query(
            `SELECT extract(epoch FROM a.effect_started_at - $2::timestamptz)::float8 AS seconds
               FROM app.operations o JOIN app.operation_attempts a ON a.operation_id = o.id AND a.step = 'commit'
               WHERE o.variant_id = $1`,
            [target, started],
          ),
        )
      ).rows;
      expect(seconds).toBeLessThan(8);
    } finally {
      await worker.close();
    }
  }, 30_000);
});

describe("a post admitted ahead of its time", () => {
  it("sends a post admitted ahead of its due time when it falls due, with no other row admitted or moved", async () => {
    const wired = createRegistry([{ ...fixtureManifest, id: "aheadoftime" }]);
    const target = await admin((a) => seedDueTarget(a, ws, -4, "aheadoftime"));
    const worker = await startWorker({
      connectionString: db.url("worker"),
      pool: db.pool("worker"),
      logger,
      media,
      ledger: media.storage,
      mail: {
        keys,
        pepper: new SealedSecret("ledger-tick-pepper-for-tests-0123456789"),
        smtpUrl: new SealedSecret("smtp://127.0.0.1:9"),
        from: "noreply@mail.example.test",
      },
      registry: wired,
      adapters: { aheadoftime: createFixtureAdapter({ baseUrl: simulator.url }) },
      fetchFor: () => fetch,
      ledgerIntervalMs: 300,
    });
    try {
      const read = async () =>
        (
          await admin((a) =>
            a.query(
              "SELECT state, clock_timestamp() < due_at AS early FROM app.operations WHERE variant_id = $1",
              [target],
            ),
          )
        ).rows[0] as { state: string; early: boolean } | undefined;
      const deadline = Date.now() + 15_000;
      const until = async (done: (found: Awaited<ReturnType<typeof read>>) => boolean) => {
        let found = await read();
        while (!done(found) && Date.now() < deadline) {
          await sleep(100);
          found = await read();
        }
        return found;
      };
      // Seen before it is due, it is pending and not sent; a slow start that first sees it after its time says nothing here.
      const first = await until((found) => found !== undefined);
      if (first?.early) expect(first.state).toBe("pending");
      expect((await until((found) => found?.state === "published"))?.state).toBe("published");
    } finally {
      await worker.close();
    }
  }, 30_000);
});

describe("a provider added without a migrate", () => {
  it("has its queues created when the worker starts, so admission can wake it", async () => {
    const added = createRegistry([{ ...fixtureManifest, id: "addedlate" }]);
    const worker = await startWorker({
      connectionString: db.url("worker"),
      pool: db.pool("worker"),
      logger,
      media,
      ledger: media.storage,
      mail: {
        keys,
        pepper: new SealedSecret("ledger-tick-pepper-for-tests-0123456789"),
        smtpUrl: new SealedSecret("smtp://127.0.0.1:9"),
        from: "noreply@mail.example.test",
      },
      registry: added,
      ledgerIntervalMs: 60_000,
    });
    try {
      const queues = await admin((a) =>
        a.query("SELECT name, policy FROM pgboss.queue WHERE name LIKE '%.addedlate' ORDER BY name"),
      );
      expect(queues.rows).toEqual([
        { name: "publish.addedlate", policy: "short" },
        { name: "reconcile.addedlate", policy: "short" },
      ]);
    } finally {
      await worker.close();
    }
  });
});

describe("a lost wake-up", () => {
  it("loses nothing: the operation the tick admitted is claimed by a turn that no job woke", async () => {
    await admin(async (a) => {
      await a.query("DELETE FROM app.usage_reservations");
      await a.query("DELETE FROM app.operations");
      // No other target of this file is waiting to be admitted, so the turn can only meet the one below.
      await a.query(
        "UPDATE app.post_variants SET schedule_state = 'draft' WHERE schedule_state = 'scheduled'",
      );
    });
    const queue = boss();
    await queue.start();
    const variant = await admin((a) => seedDueTarget(a, ws));
    try {
      await createLedgerTick({
        pool: db.pool("worker"),
        boss: queue,
        registry,
        logger,
        credentials: credentials(),
      }).tick();
      await admin(async (a) => void (await a.query("DELETE FROM pgboss.job WHERE name = 'publish.fixture'")));
    } finally {
      await queue.stop({ graceful: true });
    }
    const turn = await runTurn({
      pool: db.pool("worker"),
      logger,
      registry,
      adapters: { fixture: createFixtureAdapter({ baseUrl: simulator.url }) },
      fetchFor: () => fetch,
      credentials: credentials(),
      queue: "publish.fixture",
      owner: "owner-w",
      closing: new AbortController().signal,
      // The queue is stopped by here: a wake-up is accepted and dropped.
      boss: { send: async () => "job" },
    });
    const made = await admin(async (a) =>
      a.query("SELECT id, state FROM app.operations WHERE variant_id = $1", [variant]),
    );
    expect(made.rows.length).toBe(1);
    expect(turn).toMatchObject({ kind: "dispatched", id: made.rows[0].id });
    expect(made.rows[0].state).toBe("published");
  });
});

describe("a backlog larger than one admission batch", () => {
  it("is admitted by one tick, batch after batch", async () => {
    const home = await admin((a) => seedWorkspace(a));
    await admin(async (a) => {
      for (let n = 0; n < 105; n++) await seedDueTarget(a, home);
    });
    const queue = boss();
    await queue.start();
    try {
      await createLedgerTick({
        pool: db.pool("worker"),
        boss: queue,
        registry,
        logger,
        credentials: credentials(),
      }).tick();
    } finally {
      await queue.stop({ graceful: true });
    }
    const made = await admin((a) =>
      a.query("SELECT count(*)::int AS n FROM app.operations WHERE workspace_id = $1", [home]),
    );
    expect(made.rows[0].n).toBe(105);
  }, 30_000);
});

// The posts of one call to the database, and the calls of one tick.
const ADMIT_BATCH = 100;
const MAX_ADMIT_BATCHES = 5;
const MORE_THAN_ONE_TICK = MAX_ADMIT_BATCHES * ADMIT_BATCH + 5;

describe("a backlog past one tick's admissions", () => {
  let backlog: Backlog;
  beforeAll(async () => {
    backlog = await openBacklog(inject("shoutoryTemplate"));
  });
  afterAll(() => backlog.drop());

  it("is admitted whole by the running loop, with no wait for its interval", async () => {
    const home = await backlog.plant(MORE_THAN_ONE_TICK);
    const { tick } = backlog.looping(simulator.url);
    tick.start();
    try {
      for (let tries = 0; tries < 300 && (await backlog.admitted(home)) < MORE_THAN_ONE_TICK; tries++)
        await sleep(100);
      expect(await backlog.admitted(home)).toBe(MORE_THAN_ONE_TICK);
    } finally {
      await tick.stop();
    }
  }, 60_000);

  it("is admitted past a post another session holds, which a later tick takes", async () => {
    const home = await backlog.plant(ADMIT_BATCH + 5);
    const { tick } = backlog.looping(simulator.url);
    await backlog.inOwn(async (holder) => {
      await holder.query("BEGIN");
      await holder.query(
        `SELECT 1 FROM app.posts WHERE id =
           (SELECT post_id FROM app.post_variants WHERE workspace_id = $1 ORDER BY id LIMIT 1) FOR UPDATE`,
        [home],
      );
      await tick.tick();
      expect(await backlog.admitted(home)).toBe(ADMIT_BATCH + 4);
      await holder.query("ROLLBACK");
    });
    await tick.tick();
    expect(await backlog.admitted(home)).toBe(ADMIT_BATCH + 5);
  }, 60_000);

  it("ends with a stop, the rest left for the next start", async () => {
    const home = await backlog.plant(MORE_THAN_ONE_TICK);
    let stopped: Promise<void> | undefined;
    const { tick, sent } = backlog.looping(simulator.url, () => {
      stopped ??= tick.stop();
    });
    tick.start();
    for (let tries = 0; tries < 300 && stopped === undefined; tries++) await sleep(20);
    await stopped;
    const left = [await backlog.admitted(home), sent.ticks];
    await sleep(500);
    expect([await backlog.admitted(home), sent.ticks]).toEqual(left);
    expect(left[0]).toBe(ADMIT_BATCH);
  }, 60_000);
});

describe("a whole batch of posts sent back for approval", () => {
  let backlog: Backlog;
  beforeAll(async () => {
    backlog = await openBacklog(inject("shoutoryTemplate"));
  });
  afterAll(() => backlog.drop());

  it("does not hold back the posts due after them, and wakes a queue for those alone", async () => {
    const covered = await backlog.plant(ADMIT_BATCH);
    await backlog.cover(covered);
    const after = await backlog.beside(3);
    let woken = 0;
    const { tick } = backlog.looping(simulator.url, () => {
      woken += 1;
    });
    tick.start();
    try {
      for (let tries = 0; tries < 100 && (await backlog.admitted(after)) < 3; tries++) await sleep(100);
      expect([await backlog.admitted(after), await backlog.admitted(covered), woken]).toEqual([3, 0, 1]);
    } finally {
      await tick.stop();
    }
  }, 60_000);
});

describe("the ledger loop with nothing it can admit", () => {
  let backlog: Backlog;
  beforeAll(async () => {
    backlog = await openBacklog(inject("shoutoryTemplate"));
  });
  afterAll(() => backlog.drop());

  it("rests when nothing is due", async () => {
    await backlog.plant(0);
    const { tick, sent } = backlog.looping(simulator.url);
    tick.start();
    try {
      await sleep(1_500);
      expect(sent.ticks).toBe(1);
    } finally {
      await tick.stop();
    }
  });

  it("rests when admission fails", async () => {
    const home = await backlog.plant(1);
    const privilege = (verb: string) =>
      backlog.inOwn(
        async (a) =>
          void (await a.query(`${verb} EXECUTE ON FUNCTION app.admit_due_targets(int, jsonb)
            ${verb === "GRANT" ? "TO" : "FROM"} shoutory_worker`)),
      );
    await privilege("REVOKE");
    const { tick, sent } = backlog.looping(simulator.url);
    tick.start();
    try {
      await sleep(1_500);
      expect([sent.ticks, await backlog.admitted(home)]).toEqual([1, 0]);
    } finally {
      await tick.stop();
      await privilege("GRANT");
    }
  });
});

describe("a post held while its channel is away", () => {
  it("is held by the tick when its channel needs a reconnect and resumes on the tick after the reconnect", async () => {
    const queue = boss();
    await queue.start();
    const variant = await admin((a) => seedDueTarget(a, ws));
    const channelTo = (state: string) =>
      admin((a) =>
        a.query(
          "UPDATE app.channels SET connection_state = $1 WHERE id = (SELECT channel_id FROM app.post_variants WHERE id = $2)",
          [state, variant],
        ),
      );
    const state = async () =>
      (
        await admin((a) => a.query("SELECT state FROM app.operations WHERE variant_id = $1", [variant]))
      ).rows.map((row) => row.state as string);
    try {
      const tick = createLedgerTick({
        pool: db.pool("worker"),
        boss: queue,
        registry,
        logger,
        credentials: credentials(),
      });
      await tick.tick();
      expect(await state()).toEqual(["pending"]);
      await channelTo("needs_reconnect");
      await tick.tick();
      expect(await state()).toEqual(["blocked_reconnect"]);
      await channelTo("connected");
      await tick.tick();
      expect(await state()).toEqual(["pending"]);
    } finally {
      await queue.stop({ graceful: true });
    }
  });
});

async function expiringChannel(account: string): Promise<string> {
  const channel = await connectChannel(db.pool("worker"), {
    workspace: ws,
    provider: fixtureManifest.id,
    account,
  });
  await admin((a) =>
    a.query(
      "UPDATE app.channel_credentials SET access_expires_at = now() + interval '5 days' WHERE channel_id = $1",
      [channel],
    ),
  );
  return channel;
}
const cardsOf = async (channel: string) =>
  (
    await admin((a) =>
      a.query(
        `SELECT n.kind, n.level FROM app.notifications n
         JOIN app.channel_credentials k ON k.id = n.subject_id WHERE k.channel_id = $1`,
        [channel],
      ),
    )
  ).rows;
async function carded(channel: string): Promise<void> {
  for (let tries = 0; tries < 100 && (await cardsOf(channel)).length === 0; tries++) await sleep(50);
  expect((await cardsOf(channel)).length).toBeGreaterThan(0);
}

describe("the notices of the tick", () => {
  it("a token that expires in five days gets its card and mail on a round of the notices, and not again on the next", async () => {
    const channel = await expiringChannel("tick-notice-account");
    const queue = boss();
    await queue.start();
    const tick = createLedgerTick({
      pool: db.pool("worker"),
      boss: queue,
      registry,
      logger,
      credentials: credentials(),
      intervalMs: 50,
    });
    tick.start();
    try {
      await carded(channel);
      // A second expiring channel is carded only by a later round, which looks at the first one again.
      await carded(await expiringChannel("tick-notice-later-account"));
    } finally {
      // Stopping waits for the round in flight.
      await tick.stop();
      await queue.stop({ graceful: true });
    }
    expect(await cardsOf(channel)).toEqual([{ kind: "token_expiry", level: "g1:7d" }]);
  });
});

describe("one failing step of the tick", () => {
  it("is logged and does not stop the sweep of due moves or the admission", async () => {
    const queue = boss();
    await queue.start();
    const variant = await admin((a) => seedDueTarget(a, ws));
    await admin(
      async (a) =>
        void (await a.query("REVOKE EXECUTE ON FUNCTION app.sweep_leases(jsonb) FROM shoutory_worker")),
    );
    try {
      const tick = createLedgerTick({
        pool: db.pool("worker"),
        boss: queue,
        registry,
        logger,
        credentials: credentials(),
      });
      await expect(tick.tick()).resolves.toBeUndefined();
    } finally {
      await admin(
        async (a) =>
          void (await a.query("GRANT EXECUTE ON FUNCTION app.sweep_leases(jsonb) TO shoutory_worker")),
      );
      await queue.stop({ graceful: true });
    }
    const failed = lines.find((line) => line.includes("ledger tick step failed")) ?? "";
    expect(failed).toContain("expired leases");
    expect(failed).toContain("42501");
    const made = await admin(async (a) =>
      a.query("SELECT count(*)::int AS n FROM app.operations WHERE variant_id = $1", [variant]),
    );
    expect(made.rows[0].n).toBe(1);
  });
});

// A way out that forgets to ask whether an earlier send is unproven: the move as it was before that question.
const FORGETFUL = `CREATE OR REPLACE FUNCTION app.ledger_due_move(p_ws uuid, p_id uuid) RETURNS void
  LANGUAGE plpgsql SET search_path TO 'pg_catalog', 'pg_temp' AS $$
  BEGIN
    PERFORM app.ledger_prelock(p_ws, p_id);
    UPDATE app.operations AS o SET state = 'missed', last_actor = 'S' WHERE o.workspace_id = p_ws AND o.id = p_id;
    INSERT INTO app.outbox (workspace_id, type, payload) VALUES (p_ws, 'operation.missed',
      jsonb_build_object('operation_id', p_id, 'from', 'pending', 'to', 'missed'));
  END $$`;

describe("a sweep that meets a refused ending goes on with the others and logs it once", () => {
  it("names the row and both states, and leaves it alone for a while", async () => {
    const queue = boss();
    await queue.start();
    const sound = await admin(async (a) => {
      const found = await a.query(
        "SELECT pg_get_functiondef('app.ledger_due_move(uuid,uuid)'::regprocedure) AS f",
      );
      return found.rows[0].f as string;
    });
    try {
      const variants = [await admin((a) => seedDueTarget(a, ws)), await admin((a) => seedDueTarget(a, ws))];
      await withSystem(db.pool("worker"), "ledger", (tx) => admitAndWake(tx, queue, registry));
      const [unproven, proven] = await admin(async (a) => {
        const ids: string[] = [];
        for (const variant of variants) {
          const made = await a.query(
            "UPDATE app.operations SET lateness_deadline = now() - interval '1 minute' WHERE variant_id = $1 RETURNING id",
            [variant],
          );
          ids.push(made.rows[0].id as string);
        }
        await a.query(
          `INSERT INTO app.operation_attempts (workspace_id, operation_id, attempt_no, step, fencing_token, effect)
           SELECT workspace_id, id, 1, 'commit', 1, 'possible' FROM app.operations WHERE id = $1`,
          [ids[0]],
        );
        await a.query(FORGETFUL);
        return ids;
      });
      const tick = createLedgerTick({
        pool: db.pool("worker"),
        boss: queue,
        registry,
        logger,
        credentials: credentials(),
      });
      lines.length = 0;
      await tick.tick();
      await tick.tick();
      const states = await admin(async (a) =>
        a.query("SELECT id, state FROM app.operations WHERE id = ANY ($1)", [[unproven, proven]]),
      );
      expect(Object.fromEntries(states.rows.map((row) => [row.id, row.state]))).toEqual({
        [unproven as string]: "pending",
        [proven as string]: "missed",
      });
      const named = lines.filter((line) => line.includes(unproven as string));
      expect(named).toHaveLength(1);
      expect(JSON.parse(named[0] as string)).toMatchObject({ from: "pending", to: "missed" });
    } finally {
      await admin(async (a) => void (await a.query(sound)));
      await queue.stop({ graceful: true });
    }
  });
});

describe("a tick whose notices are slow", () => {
  it("has the due post admitted and its queue woken while the notices are still held", async () => {
    await admin(async (a) => void (await a.query("DELETE FROM pgboss.job WHERE name = 'publish.fixture'")));
    const queue = boss();
    await queue.start();
    const variant = await admin((a) => seedDueTarget(a, ws));
    const tick = createLedgerTick({
      pool: db.pool("worker"),
      boss: queue,
      registry,
      logger,
      adapters: { [fixtureManifest.id]: createFixtureAdapter({ baseUrl: simulator.url }) },
      credentials: credentials(),
    });
    let running: Promise<void> = Promise.resolve();
    try {
      await admin(async (holder) => {
        await holder.query("BEGIN");
        // Of all the tick's steps only the look for notices reads the feeds.
        await holder.query("LOCK TABLE app.rss_feeds IN ACCESS EXCLUSIVE MODE");
        running = tick.tick();
        const deadline = Date.now() + 2_500;
        while (Date.now() < deadline && ((await operationsOf(variant)) === 0 || (await jobs()) === 0))
          await sleep(50);
        // Admission queues a wake-up of its own, so there may be two.
        expect([await operationsOf(variant), (await jobs()) > 0]).toEqual([1, true]);
        await holder.query("ROLLBACK");
      });
    } finally {
      await running;
      await queue.stop({ graceful: true });
    }
  });
});

// The tests before this one left over a hundred events no worker ever read, and wake-ups for queues this worker does
// not read. Only the events of this run's move are waited for, so a slow host cannot fail the test by draining that
// backlog at the relay's rate; and a wake-up past two minutes old is job lag.
async function dropLeftovers() {
  await admin((a) => a.query("UPDATE app.outbox SET dead_at = now() WHERE dispatched_at IS NULL"));
  await admin((a) =>
    a.query("DELETE FROM pgboss.job WHERE name LIKE 'publish.%' OR name LIKE 'reconcile.%'"),
  );
}

describe("the outbox after a ledger move", () => {
  it("a worker run that moves one operation leaves /statusz nothing to name after 60 s", async () => {
    await dropLeftovers();
    const target = await admin((a) => seedDueTarget(a, ws));
    const worker = await startWorker({
      connectionString: db.url("worker"),
      pool: db.pool("worker"),
      logger,
      media,
      ledger: media.storage,
      mail: {
        keys,
        pepper: new SealedSecret("ledger-tick-pepper-for-tests-0123456789"),
        smtpUrl: new SealedSecret("smtp://127.0.0.1:9"),
        from: "noreply@mail.example.test",
      },
      registry,
      ledgerIntervalMs: 50,
    });
    try {
      for (let tries = 0; tries < 100 && (await operationsOf(target)) === 0; tries++) await sleep(50);
      // The worker closes only after the relay has ended every event of the moves: a closing relay leaves the rest claimed.
      const open = () =>
        admin(async (a) =>
          Number(
            (
              await a.query(
                "SELECT count(*) AS n FROM app.outbox o WHERE type LIKE 'operation.%' AND o.dispatched_at IS NULL AND to_jsonb(o) ->> 'dead_at' IS NULL",
              )
            ).rows[0].n,
          ),
        );
      for (let tries = 0; tries < 100 && (await open()) > 0; tries++) await sleep(50);
      expect(await open()).toBe(0);
    } finally {
      await worker.close();
    }
    // The process around a worker reports it; this test starts the worker alone.
    await db
      .pool("worker")
      .query("SELECT app.copy_report('tick-worker', 'worker', NULL, NULL, false, NULL, NULL)");
    await admin(async (a) => {
      await ensureOutboxLeaf(a, new Date(Date.now() - 120_000));
      await a.query(
        "UPDATE app.outbox SET created_at = created_at - interval '2 minutes' WHERE type LIKE 'operation.%'",
      );
    });
    const appPool = createAppPool(db.url("app"), () => undefined);
    try {
      expect(await statusReport({ pool: appPool, manifests: [], now: new Date() })).toMatchObject({
        causes: [],
        unavailable: [],
      });
    } finally {
      await appPool.end();
    }
  }, 30_000);
});
