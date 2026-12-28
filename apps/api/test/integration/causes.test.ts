import { setTimeout as sleep } from "node:timers/promises";
import { createAppPool } from "@shoutory/db/pool";
import { cloneTemplate, readTestEnv, type TestDatabase, withAdminClient } from "@shoutory/db/testing";
import { manifestSchema } from "@shoutory/provider-sdk/manifest";
import { fixtureOAuthManifest } from "@shoutory/testkit/fixture-oauth/manifest";
import { describe, expect, inject, it, vi } from "vitest";
import {
  plantChannel,
  planting,
  plantSpace,
  plantTarget,
  type Space,
  type SpaceSpec,
  type Target,
} from "../../../../packages/db/test/support/outcome-seed.js";
import { evaluateCauses, statusReport, workOutCauses } from "../../src/health/status.js";
import { createLogger } from "../../src/logging/logger.js";
import { createCopyReporter } from "../../src/telemetry/copy.js";

const env = readTestEnv();
type Admin = Parameters<Parameters<typeof withAdminClient>[2]>[0];

const MINUTE = 60_000;
const ago = (milliseconds: number) => new Date(Date.now() - milliseconds);
const GIB = 1024 ** 3;

// A database of its own with one live worker: whatever is named afterwards is what the case planted.
async function withWorld(run: (world: World) => Promise<void>): Promise<void> {
  const db: TestDatabase = await cloneTemplate(env, inject("shoutoryTemplate"));
  const pool = createAppPool(db.url("app"), () => undefined);
  const admin = <T>(work: (client: Admin) => Promise<T>) => withAdminClient(env, db.name, work);
  const copy = (id: string, seenAgo = 0, more: Record<string, unknown> = {}) => {
    const columns: Record<string, unknown> = {
      worker_id: id,
      role: "worker",
      seen_at: ago(seenAgo),
      ...more,
    };
    const names = Object.keys(columns);
    return admin((client) =>
      client.query(
        `INSERT INTO app.worker_heartbeats (${names.join(", ")})
         VALUES (${names.map((_, at) => `$${at + 1}`).join(", ")})`,
        Object.values(columns),
      ),
    );
  };
  const lines: string[] = [];
  const logger = createLogger({ secrets: [], stream: { write: (line) => void lines.push(line) } });
  try {
    await copy("causes-worker");
    await run({ db, pool, admin, copy, logger, lines });
  } finally {
    await pool.end();
    await db.drop();
  }
}

interface World {
  readonly db: TestDatabase;
  readonly pool: ReturnType<typeof createAppPool>;
  readonly admin: <T>(work: (client: Admin) => Promise<T>) => Promise<T>;
  readonly copy: (id: string, seenAgo?: number, more?: Record<string, unknown>) => Promise<unknown>;
  readonly logger: ReturnType<typeof createLogger>;
  readonly lines: string[];
}

const inSpace = (world: World, plant: (client: Admin, space: Space) => Promise<unknown>) =>
  world.admin((client) =>
    planting(client, async () => void (await plant(client, await plantSpace(client, "causes")))),
  );
const targets =
  (...list: Target[]) =>
  (world: World) =>
    inSpace(world, async (client, space) => {
      for (const target of list) await plantTarget(client, space, target);
    });
const minuteRow =
  (figures: Record<string, unknown>, at = 0) =>
  (world: World) => {
    const columns: Record<string, unknown> = {
      copy_id: "causes-worker",
      minute: new Date(Math.floor((Date.now() - at) / MINUTE) * MINUTE),
      total: 0,
      failed: 0,
      refused: 0,
      ...figures,
    };
    const names = Object.keys(columns);
    return world.admin((client) =>
      client.query(
        `INSERT INTO app.copy_minutes (${names.join(", ")}, bands)
       VALUES (${names.map((_, i) => `$${i + 1}`).join(", ")}, array_fill(0, ARRAY[11]))`,
        Object.values(columns),
      ),
    );
  };

/** Targets on two channels of one network: the failed ones are spread as given. */
const endings =
  (failed: number, sent: number, failingChannels: 1 | 2, bad: object = { state: "failed" }) =>
  (world: World) =>
    inSpace(world, async (client, space) => {
      const other = await plantChannel(client, space.workspace, "causes-other");
      for (let at = 0; at < failed + sent; at += 1)
        await plantTarget(client, space, {
          channel: failingChannels === 2 && at % 2 === 0 ? other : space.channel,
          operations: [
            {
              ...(at < failed ? (bad as { state: string }) : { state: "published" }),
              settled: ago((at + 1) * MINUTE),
            },
          ],
        });
    });
const NOT_ACCEPTED = { state: "missed", more: { reason_code: "provider_not_accepting" } };

const pending = (state: string, more: Record<string, unknown>): Target => ({
  schedule: "in_progress",
  operations: [{ state, more }],
});

const tenMinutesLate = (more: Record<string, unknown> = {}): Target => ({
  schedule: "scheduled",
  due: ago(10 * MINUTE),
  operations: [],
  more,
});

/** Due posts that admission passes over on purpose, or that have moved elsewhere. */
const waitingOnPurpose = async (world: World) => {
  const space = (name: string, spec: SpaceSpec, target: Target) =>
    world.admin(async (client) => {
      let workspace = "";
      await planting(client, async () => {
        const made = await plantSpace(client, name, spec);
        await plantTarget(client, made, target);
        workspace = made.workspace;
      });
      return workspace;
    });
  await space("causes-held", {}, tenMinutesLate({ held_at: new Date() }));
  const deleted = await space("causes-deleted", {}, tenMinutesLate());
  await world.admin((client) =>
    client.query("UPDATE app.workspaces SET archived_at = now() WHERE id = $1", [deleted]),
  );
  // Put off by a daily limit, and waiting for a channel that is not connected.
  const putOff = { next_attempt_at: new Date(Date.now() + 60 * MINUTE) };
  await space("causes-limited", {}, pending("pending", putOff));
  const due = { next_attempt_at: ago(10 * MINUTE) };
  await space("causes-unlinked", { connection: "disconnected" }, pending("pending", due));
};

// A test server's own sessions cannot be driven to a limit, so this case's database answers a count of its own.
const connections = (used: number) => (world: World) =>
  world.admin((client) =>
    client.query(`CREATE OR REPLACE FUNCTION app.database_figures()
      RETURNS TABLE(name text, version text, size_bytes bigint, connections_used bigint, connections_own bigint,
        connections_other bigint, connections_about boolean, connections_max integer,
        longest_transaction_seconds double precision, standbys jsonb)
      LANGUAGE sql AS $$ SELECT 'x', '18', 0::bigint, ${used}::bigint, ${used}::bigint, 0::bigint, false, 100,
        0::double precision, NULL::jsonb $$`),
  );

// What is planted, what is named, and what could not be read where that is anything.
type Planted = [string, (world: World) => Promise<unknown>, object[], string[]?];
const CAUSES: Planted[] = [
  ["nothing is wrong", async () => undefined, []],
  [
    "a post waits for approval, one was missed and one needs a person",
    targets(
      { schedule: "needs_approval", due: ago(60 * MINUTE), operations: [] },
      { operations: [{ state: "missed", settled: ago(MINUTE) }] },
      pending("needs_human", {}),
    ),
    [],
  ],
  [
    "a due post has waited ten minutes",
    targets({ schedule: "scheduled", due: ago(10 * MINUTE), operations: [] }),
    [{ cause: "post_overdue" }],
  ],
  [
    "a due post has waited two minutes",
    targets({ schedule: "scheduled", due: ago(2 * MINUTE), operations: [] }),
    [],
  ],
  ["due posts are held, being deleted, over a limit or without a channel", waitingOnPurpose, []],
  [
    "a due post was set aside by admission for a while",
    targets(tenMinutesLate({ admit_skip_until: new Date(Date.now() + 60 * MINUTE) })),
    [{ cause: "post_overdue" }],
  ],
  [
    "a claim's lease ran out three minutes ago",
    targets(pending("dispatching", { lease_owner: "gone", lease_expires_at: ago(3 * MINUTE) })),
    [{ cause: "stuck_operation", count: 1 }],
  ],
  [
    "a check of an unknown outcome is eleven minutes late",
    targets(pending("unknown_external_state", { next_check_at: ago(11 * MINUTE) })),
    [{ cause: "reconcile_overdue", count: 1 }],
  ],
  [
    "a check is eleven minutes late in each state a check waits in",
    targets(
      pending("processing", { next_check_at: ago(11 * MINUTE) }),
      pending("provider_accepted", { next_check_at: ago(11 * MINUTE) }),
      pending("reconciling", { next_check_at: ago(11 * MINUTE) }),
    ),
    [{ cause: "reconcile_overdue", count: 3 }],
  ],
  [
    "a post that waits for its author, a retry, a pause or a reconnection keeps an old check time",
    targets(
      pending("needs_human", { next_check_at: ago(60 * MINUTE) }),
      pending("retry_wait", { next_check_at: ago(60 * MINUTE) }),
      pending("paused", { next_check_at: ago(60 * MINUTE) }),
      pending("blocked_reconnect", {
        next_check_at: ago(60 * MINUTE),
        blocked_since: ago(60 * MINUTE),
        reason_code: "pending",
      }),
    ),
    [],
  ],
  [
    "a copy was last heard five minutes ago",
    (world) => world.copy("causes-gone", 5 * MINUTE),
    [{ cause: "copy_vanished", count: 1 }],
  ],
  ["a copy was last heard two days ago", (world) => world.copy("causes-old", 48 * 60 * MINUTE), []],
  [
    "a vanished copy was dismissed, and another signed off",
    async (world) => {
      await world.copy("causes-dismissed", 5 * MINUTE, { dismissed_at: new Date() });
      await world.copy("causes-stopped", 5 * MINUTE, { stopped_at: new Date() });
    },
    [],
  ],
  [
    "a live copy's figures are ten minutes old",
    minuteRow({}, 10 * MINUTE),
    [{ cause: "figures_old", count: 1 }],
  ],
  [
    "a live copy has run for four minutes and never stored a minute",
    (world) => world.copy("causes-mute", 0, { started_at: ago(4 * MINUTE) }),
    [{ cause: "figures_old", count: 1 }],
  ],
  [
    "a live copy that started two minutes ago has stored none yet",
    (world) => world.copy("causes-new", 0, { started_at: ago(2 * MINUTE) }),
    [],
  ],
  // A total of nothing beside no free space is a directory that was asked and did not answer.
  ["a disk was asked for its size and did not say", minuteRow({ storage_total: 0 }), [], ["storage_low"]],
  ["a copy in a container could not read its memory", minuteRow({ cpu_allowed: 2 }), [], ["memory_high"]],
  ["a copy outside a container has no figures of one", minuteRow({}), []],
  [
    "memory could not be read and a copy was killed for it",
    minuteRow({ cpu_allowed: 2, new_kills: 1 }),
    [{ cause: "memory_high" }],
  ],
  [
    "a disk has 1 GiB free",
    minuteRow({ storage_free: GIB, storage_total: 8 * GIB }),
    [{ cause: "storage_low" }],
  ],
  [
    "a disk has 5% free and more than 20 GiB",
    minuteRow({ storage_free: 50 * GIB, storage_total: 1024 * GIB }),
    [],
  ],
  [
    "a disk has 8% free and under 20 GiB",
    minuteRow({ storage_free: 8 * GIB, storage_total: 100 * GIB }),
    [{ cause: "storage_low" }],
  ],
  ["a copy was killed for memory", minuteRow({ new_kills: 1 }), [{ cause: "memory_high" }]],
  ["a copy's memory is over 90%", minuteRow({ mem_peak: 95, mem_limit: 100 }), [{ cause: "memory_high" }]],
  [
    "six of a network's last ten endings failed over two channels",
    endings(6, 4, 2),
    [{ cause: "network_failing", provider_id: "fixture" }],
  ],
  ["five of its last ten failed", endings(5, 5, 2), []],
  [
    "six of a network's last ten endings were missed because it did not accept them",
    endings(6, 4, 2, NOT_ACCEPTED),
    [{ cause: "network_failing", provider_id: "fixture" }],
  ],
  ["six of its last ten were missed for another reason", endings(6, 4, 2, { state: "missed" }), []],
  ["the failures are all one channel's of two", endings(6, 4, 1), []],
  ["only four endings, all failed", endings(4, 0, 2), []],
  ["80 of 100 usable connections are used", connections(80), [{ cause: "connections_high" }]],
  ["79 of 100 are", connections(79), []],
];

describe("what is named as wrong", () => {
  it.each(CAUSES)("when %s", async (_title, plant, causes, unavailable = []) => {
    await withWorld(async (world) => {
      await plant(world);
      const report = await workOutCauses({ pool: world.pool, manifests: [], now: new Date() });
      expect(report).toEqual({ causes, unavailable });
    });
  });

  it("says which cause it could not read, and still names the others", async () => {
    await withWorld(async (world) => {
      await world.admin((client) =>
        client.query("REVOKE EXECUTE ON FUNCTION app.database_figures() FROM shoutory_app"),
      );
      await world.copy("causes-gone", 5 * MINUTE);
      const report = await workOutCauses({
        pool: world.pool,
        logger: world.logger,
        manifests: [],
        now: new Date(),
      });
      expect(report).toEqual({
        causes: [{ cause: "copy_vanished", count: 1 }],
        unavailable: ["connections_high"],
      });
      expect(world.lines.filter((line) => line.includes("could not be read"))).toHaveLength(1);
    });
  });
});

const alerts = (lines: string[]) =>
  lines.flatMap((line) => {
    const said = JSON.parse(line) as { msg?: string; cause?: string; change?: string };
    return said.msg === "operator_alert" ? [`${said.cause} ${said.change}`] : [];
  });

/** A copy that serves the API only, reporting often, so that its causes are worked out at once. */
const apiCopy = (world: World) =>
  createCopyReporter({
    pool: world.pool,
    logger: world.logger,
    manifests: [],
    id: "causes-api",
    name: "api",
    version: null,
    intervalMs: 20,
  });

// What is stored, and whether its two times are within a minute of the database's own.
const stored = async (world: World) =>
  (
    await world.admin((client) =>
      client.query(
        `SELECT causes -> 'causes' AS found,
           abs(extract(epoch FROM clock_timestamp() - claimed_at)) < 60 AS claimed_now,
           abs(extract(epoch FROM clock_timestamp() - evaluated_at)) < 60 AS evaluated_now
         FROM app.status_causes`,
      ),
    )
  ).rows[0];

describe("the causes every copy shares", () => {
  it("are timed by the database, however far ahead the clock of the process is", async () => {
    await withWorld(async (world) => {
      vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 60 * MINUTE });
      const copy = apiCopy(world);
      try {
        await copy.report("api");
        await expect
          .poll(() => stored(world), { timeout: 2_000 })
          .toEqual({ found: [], claimed_now: true, evaluated_now: true });
        copy.pause();
        await world.admin((client) =>
          client.query(
            `INSERT INTO app.worker_heartbeats (worker_id, role, seen_at)
             VALUES ('causes-gone', 'worker', now() - interval '5 minutes')`,
          ),
        );
        // Still the stored answer, which an hour-ahead reader would have thrown away.
        expect((await statusReport({ pool: world.pool, manifests: [] })).causes).toEqual([]);
      } finally {
        copy.pause();
        vi.useRealTimers();
      }
    });
  });

  it("name a dead worker from a copy that runs none", async () => {
    await withWorld(async (world) => {
      await world.admin((client) =>
        client.query("UPDATE app.worker_heartbeats SET seen_at = now() - interval '5 minutes'"),
      );
      const copy = apiCopy(world);
      try {
        await copy.report("api");
        await expect.poll(() => alerts(world.lines), { timeout: 3_000 }).toContain("no_worker raised");
      } finally {
        copy.pause();
      }
    });
  });
});

describe("a network's API version that ends soon", () => {
  const base = manifestSchema.parse(fixtureOAuthManifest);
  const sunset = new Date(Date.now() + 10 * 86_400_000).toISOString().slice(0, 10);
  const ending = { ...base, apiVersions: base.apiVersions.slice(0, 1).map((v) => ({ ...v, sunset })) };

  it("is raised by a copy and is still there after its second evaluation", async () => {
    await withWorld(async (world) => {
      const copy = createCopyReporter({
        pool: world.pool,
        logger: world.logger,
        manifests: [ending],
        id: "causes-api",
        name: "api",
        version: null,
        intervalMs: 20,
      });
      const causes = async () =>
        ((await stored(world))?.found as { cause: string }[] | undefined)?.map((one) => one.cause);
      try {
        await copy.report("api");
        await expect.poll(causes, { timeout: 3_000 }).toContain("api_version_ending");
        // A minute on, by the database's clock: the next report's evaluation is due.
        await world.admin((client) =>
          client.query(
            `UPDATE app.status_causes SET claimed_at = claimed_at - interval '2 minutes',
               evaluated_at = evaluated_at - interval '2 minutes'`,
          ),
        );
        await expect.poll(async () => (await stored(world))?.evaluated_now, { timeout: 3_000 }).toBe(true);
        expect(await causes()).toContain("api_version_ending");
        expect(alerts(world.lines).filter((line) => line.startsWith("api_version_ending"))).toEqual([
          "api_version_ending raised",
        ]);
      } finally {
        copy.pause();
      }
    });
  });
});

describe("how one copy's answer serves them all", () => {
  it("is read on a worker's connections too", async () => {
    await withWorld(async (world) => {
      const pool = createAppPool(world.db.url("worker"), () => undefined);
      try {
        await world.copy("causes-gone", 5 * MINUTE);
        expect(await workOutCauses({ pool, manifests: [], now: new Date() })).toEqual({
          causes: [{ cause: "copy_vanished", count: 1 }],
          unavailable: [],
        });
      } finally {
        await pool.end();
      }
    });
  });

  it("logs nothing where a later answer was stored meanwhile", async () => {
    await withWorld(async (world) => {
      await world.copy("causes-gone", 5 * MINUTE);
      await world.admin((client) =>
        client.query("UPDATE app.status_causes SET evaluated_at = now() + interval '1 hour'"),
      );
      await evaluateCauses({ pool: world.pool, logger: world.logger, manifests: [], now: new Date() });
      expect(alerts(world.lines)).toEqual([]);
    });
  });
});

// The first evaluation to reach its store waits there until the second is about to store too.
function storedInTurn(pool: World["pool"]) {
  let release = (): void => undefined;
  let reached = (): void => undefined;
  const held = new Promise<void>((done) => {
    release = done;
  });
  const gate = {
    first: Promise.resolve(),
    reached: new Promise<void>((done) => {
      reached = done;
    }),
    stores: 0,
  };
  const query = async (sql: string, values?: unknown[]) => {
    if (sql.includes("causes_store")) {
      gate.stores += 1;
      if (gate.stores === 1) {
        reached();
        await held;
      } else {
        release();
        await gate.first;
      }
    }
    return pool.query(sql, values);
  };
  return { gate, pool: { query } as unknown as World["pool"] };
}

describe("an evaluation that is slow or overtaken by a stop", () => {
  // The earlier evaluation stores while the later one is about to: each compares with what it replaced.
  it("logs a change once where two slow evaluations overlap", async () => {
    await withWorld(async (world) => {
      await world.copy("causes-gone", 5 * MINUTE);
      const start = Date.now();
      const { gate, pool } = storedInTurn(world.pool);
      const evaluate = (seconds: number) =>
        evaluateCauses({ pool, logger: world.logger, manifests: [], now: new Date(start + seconds * 1000) });
      gate.first = evaluate(0);
      await gate.reached;
      await evaluate(61);
      expect(alerts(world.lines)).toEqual(["copy_vanished raised"]);
    });
  });

  it("starts no further check once its copy has begun to stop", async () => {
    await withWorld(async (world) => {
      const asked: string[] = [];
      const gated = {
        query: (sql: string, values?: unknown[]) => {
          asked.push(sql);
          if (sql.includes("worker_status")) copy.pause();
          return world.pool.query(sql, values);
        },
        connect: () => world.pool.connect(),
      } as unknown as World["pool"];
      const copy = createCopyReporter({
        pool: gated,
        logger: world.logger,
        manifests: [],
        id: "causes-stopping",
        name: "stopping",
        version: null,
        intervalMs: 20,
      });
      try {
        await copy.report("api");
        await expect.poll(() => asked.some((sql) => sql.includes("worker_status"))).toBe(true);
        await sleep(300);
        expect(asked.filter((sql) => /copy_status|causes_store/.test(sql))).toEqual([]);
      } finally {
        copy.pause();
      }
    });
  });
});

describe("the stored answer", () => {
  it("is worked out once a minute by one copy, which logs each cause once as it comes and goes", async () => {
    await withWorld(async (world) => {
      const second: string[] = [];
      const other = createLogger({ secrets: [], stream: { write: (line) => void second.push(line) } });
      // The worker is still heard from at each later time, so only the planted copy ever vanishes. It counts as just
      // started each time, so that it is not yet expected to have stored a minute.
      const evaluate = async (seconds: number, logger = world.logger) => {
        const now = new Date(Date.now() + seconds * 1000);
        await world.admin((client) =>
          client.query(
            "UPDATE app.worker_heartbeats SET seen_at = $1, started_at = $1 WHERE worker_id = 'causes-worker'",
            [now],
          ),
        );
        await evaluateCauses({ pool: world.pool, logger, manifests: [], now });
      };
      await world.copy("causes-gone", 5 * MINUTE);
      await evaluate(0);
      await evaluate(1, other);
      await evaluate(61, other);
      await world.admin((client) =>
        client.query("DELETE FROM app.worker_heartbeats WHERE worker_id = 'causes-gone'"),
      );
      await evaluate(122);
      await evaluate(183, other);
      expect([...alerts(world.lines), ...alerts(second)]).toEqual([
        "copy_vanished raised",
        "copy_vanished cleared",
      ]);
    });
  });
});

describe("the stored answer when a read fails or it grows old", () => {
  it("keeps a standing cause whose read fails, and nothing says it cleared", async () => {
    await withWorld(async (world) => {
      const at = Date.now();
      const evaluate = (seconds: number) =>
        evaluateCauses({
          pool: world.pool,
          logger: world.logger,
          manifests: [],
          now: new Date(at + seconds * 1000),
        });
      await world.copy("causes-gone", 5 * MINUTE);
      await evaluate(0);
      await world.admin((client) =>
        client.query("REVOKE EXECUTE ON FUNCTION app.copy_status() FROM shoutory_app"),
      );
      await evaluate(61);
      const report = await statusReport({ pool: world.pool, manifests: [], now: new Date(at + 62_000) });
      expect(report.causes).toContainEqual({ cause: "copy_vanished", count: 1 });
      expect(report.unavailable).toContain("copy_vanished");
      expect(alerts(world.lines)).toEqual(["copy_vanished raised"]);
    });
  });

  it("is read for two minutes, then the reader works the causes out itself", async () => {
    await withWorld(async (world) => {
      const at = Date.now();
      await evaluateCauses({ pool: world.pool, logger: world.logger, manifests: [], now: new Date(at) });
      await world.copy("causes-gone", 5 * MINUTE);
      const read = async (seconds: number) =>
        (await statusReport({ pool: world.pool, manifests: [], now: new Date(at + seconds * 1000) })).causes;
      expect(await read(119)).toEqual([]);
      // By then the world's own worker is silent too.
      expect(await read(121)).toEqual([{ cause: "copy_vanished", count: 2 }]);
    });
  });
});
