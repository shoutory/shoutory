import { tmpdir } from "node:os";
import { join } from "node:path";
import { withSystem } from "@shoutory/db/context/system";
import { createAppPool } from "@shoutory/db/pool";
import type { PgBoss } from "pg-boss";
import { beforeAll, describe, expect, it } from "vitest";
import { subscribePublish } from "../../src/jobs/ledger/subscribe.js";
import { admitAndWake } from "../../src/jobs/ledger/tick.js";
import { runTurn } from "../../src/jobs/ledger/turn.js";
import { createLogger } from "../../src/logging/logger.js";
import { createFsDriver } from "../../src/storage/fs-driver.js";
import {
  admin,
  called,
  type Env,
  holdFirst,
  isCommit,
  isPrepare,
  logger,
  makeEnv,
  newWorkspace,
  plant,
  queueOf,
  rows,
  sleep,
  useDispatchEnv,
  workerPool,
} from "../support/ledger-dispatch-env.js";
import { connectThrough, seedDueTarget } from "../support/ledger-seed.js";

useDispatchEnv();
beforeAll(() => connectThrough(workerPool()));

const storage = createFsDriver(join(tmpdir(), "shoutory-wake-unused"));
const SLOW = 30_000;

// The worker's own subscription to the publish queue of a provider, with no tick: a post is claimed only by a wake-up.
async function wired(
  e: Env,
  closing = new AbortController(),
  using: { boss?: PgBoss; logger?: typeof logger } = {},
): Promise<AbortController> {
  await queueOf().createQueue(e.queueName, { policy: "short", retryLimit: 0 });
  await subscribePublish({
    pool: workerPool(),
    boss: using.boss ?? queueOf(),
    registry: e.registry,
    logger: using.logger ?? logger,
    adapters: e.adapters,
    fetchFor: e.fetchFor,
    credentials: e.credentials,
    owner: "wake-test",
    closing: closing.signal,
    storage,
  });
  return closing;
}

const admit = (e: Env) => withSystem(workerPool(), "ledger", (tx) => admitAndWake(tx, queueOf(), e.registry));
let workspace = "";
beforeAll(async () => {
  workspace = await newWorkspace();
});
// A scheduled post whose time is `seconds` ahead by the database clock (negative: that long ago).
const scheduledIn = async (e: Env, seconds: number) =>
  admin((client) => seedDueTarget(client, workspace, -seconds, e.providerId));

async function until(check: () => Promise<boolean>, ms: number): Promise<boolean> {
  for (const end = Date.now() + ms; Date.now() < end; ) {
    if (await check()) return true;
    await sleep(100);
  }
  return false;
}
const stateOf = async (variant: string) =>
  (await rows("SELECT state FROM app.operations WHERE variant_id = $1", [variant]))[0]?.state;
const published = (variant: string) => async () => (await stateOf(variant)) === "published";
const dueJobs = (e: Env) =>
  rows(
    "SELECT singleton_key, state FROM pgboss.job WHERE name = $1 AND singleton_key LIKE 'due:%' AND state = 'created'",
    [e.queueName],
  );

describe("the wake-up of an operation admitted ahead of its time", () => {
  it(
    "an operation admitted 5 s ahead of its time is claimed within 3 s of due with the tick not running",
    async () => {
      const e = await makeEnv();
      try {
        await wired(e);
        const variant = await scheduledIn(e, 5);
        await admit(e);
        await until(published(variant), 15_000);
        expect(await stateOf(variant)).toBe("published");
        const [late] = await rows(
          `SELECT extract(epoch FROM a.effect_started_at - o.due_at)::float8 AS s FROM app.operations o
           JOIN app.operation_attempts a ON a.operation_id = o.id AND a.step = 'commit' WHERE o.variant_id = $1`,
          [variant],
        );
        expect(Number(late?.s)).toBeLessThan(3);
      } finally {
        await e.close();
      }
    },
    SLOW,
  );
});

describe("the wake-up and the claim time", () => {
  it(
    "an operation is never claimed before its next_attempt_at and is claimed before any tick runs",
    async () => {
      const e = await makeEnv();
      try {
        await wired(e);
        const variant = await scheduledIn(e, 2);
        await admit(e);
        await until(published(variant), 12_000);
        expect(await stateOf(variant)).toBe("published");
        const [times] = await rows(
          `SELECT (min(a.started_at) >= o.next_attempt_at) AS not_early FROM app.operations o
           JOIN app.operation_attempts a ON a.operation_id = o.id WHERE o.variant_id = $1 GROUP BY o.id`,
          [variant],
        );
        expect(times?.not_early).toBe(true);
      } finally {
        await e.close();
      }
    },
    SLOW,
  );
});

describe("a duplicate deferred wake-up", () => {
  it(
    "a second wake-up with the same due-second key is dropped and the operation is still published",
    async () => {
      const e = await makeEnv();
      try {
        await wired(e);
        const variant = await scheduledIn(e, 4);
        await admit(e);
        const [op] = await rows("SELECT next_attempt_at FROM app.operations WHERE variant_id = $1", [
          variant,
        ]);
        const due = op?.next_attempt_at as Date;
        const key = `due:${e.queueName}:${Math.floor(due.getTime() / 1000)}`;
        expect(await dueJobs(e)).toEqual([{ singleton_key: key, state: "created" }]);
        const again = await queueOf().send(
          e.queueName,
          {},
          { singletonKey: key, startAfter: due.toISOString(), retryLimit: 0 },
        );
        expect(again).toBeNull();
        await until(published(variant), 15_000);
        expect(await stateOf(variant)).toBe("published");
      } finally {
        await e.close();
      }
    },
    SLOW,
  );
});

// Two operations admitted in two calls: `apart` puts their due times in different seconds, otherwise in one second.
describe("the key of a deferred wake-up is the due second", () => {
  it.each([
    { name: "two due seconds", apart: true, jobs: 2 },
    { name: "one due second", apart: false, jobs: 1 },
  ])(
    "operations admitted in separate calls with $name get $jobs deferred jobs and are both claimed before any tick",
    async ({ apart, jobs }) => {
      const e = await makeEnv();
      try {
        await wired(e);
        const [due] = await rows("SELECT date_trunc('second', now()) + interval '5 seconds' AS at");
        const admitDueAt = async (offsetSeconds: number) => {
          const variant = await scheduledIn(e, 4);
          await admin((client) =>
            client.query(
              "UPDATE app.post_variants SET due_at = $2::timestamptz + make_interval(secs => $3::float8) WHERE id = $1",
              [variant, due?.at, offsetSeconds],
            ),
          );
          await admit(e);
          return variant;
        };
        const first = await admitDueAt(0.2);
        expect(await dueJobs(e)).toHaveLength(1);
        const second = await admitDueAt(apart ? 1.2 : 0.7);
        expect(await dueJobs(e)).toHaveLength(jobs);
        expect(
          await until(async () => (await published(first)()) && (await published(second)()), 20_000),
        ).toBe(true);
        expect(e.commits.count).toBe(2);
      } finally {
        await e.close();
      }
    },
    SLOW,
  );
});

describe("the wake-up queue with a deferred job", () => {
  it(
    "a deferred due job in created does not block the tick's or reconcile's wake send",
    async () => {
      const e = await makeEnv();
      try {
        await queueOf().createQueue(e.queueName, { policy: "short", retryLimit: 0 });
        const variant = await scheduledIn(e, 5);
        await admit(e);
        expect(await dueJobs(e)).toHaveLength(1);
        const wake = await queueOf().send(e.queueName, {}, { singletonKey: "wake", retryLimit: 0 });
        expect(wake).not.toBeNull();
        expect(await stateOf(variant)).toBe("pending");
      } finally {
        await e.close();
      }
    },
    SLOW,
  );
});

describe("the tick as the safety net", () => {
  it(
    "with the deferred row missing, the next tick claims the operation",
    async () => {
      const e = await makeEnv();
      try {
        await wired(e);
        const variant = await scheduledIn(e, 2);
        await admit(e);
        await rows("DELETE FROM pgboss.job WHERE name = $1 AND singleton_key LIKE 'due:%'", [e.queueName]);
        await sleep(2500);
        await e.tick();
        await until(published(variant), 15_000);
        expect(await stateOf(variant)).toBe("published");
      } finally {
        await e.close();
      }
    },
    SLOW,
  );
});

describe("a queue at its manifest concurrency", () => {
  it(
    "a queue runs up to its manifest concurrency at once and never more",
    async () => {
      let running = 0;
      let peak = 0;
      const e = await makeEnv({
        manifest: { concurrency: 3 },
        before: async (route) => {
          if (route !== "POST /v1/posts") return;
          running += 1;
          peak = Math.max(peak, running);
          await sleep(300);
          running -= 1;
        },
      });
      try {
        await wired(e);
        const variants = await Promise.all(Array.from({ length: 8 }, () => scheduledIn(e, -30)));
        await admit(e);
        for (const variant of variants) await until(published(variant), 20_000);
        expect(await Promise.all(variants.map(stateOf))).toEqual(variants.map(() => "published"));
        expect(peak).toBe(3);
      } finally {
        await e.close();
      }
    },
    SLOW,
  );
});

describe("a loop that reaches the turn limit", () => {
  it(
    "leaves a wake-up behind, so the rest of the queue is claimed with no tick running",
    async () => {
      const e = await makeEnv({ manifest: { concurrency: 1 } });
      try {
        const planted = await Promise.all(Array.from({ length: 13 }, () => plant(e)));
        await wired(e);
        await queueOf().send(e.queueName, {}, { singletonKey: e.queueName, retryLimit: 0 });
        const all = async () =>
          (
            await rows(
              "SELECT count(*)::int AS n FROM app.operations WHERE id = ANY($1) AND state = 'published'",
              [planted],
            )
          )[0]?.n === planted.length;
        expect(await until(all, 30_000), "every planted operation was published").toBe(true);
      } finally {
        await e.close();
      }
    },
    SLOW,
  );
});

// The queue client of the worker, except that the wake-up of a queue is refused.
const refusingWakes = (boss: PgBoss): PgBoss =>
  new Proxy(boss, {
    get(target, property) {
      if (property === "send")
        return (name: string, data: object, options?: { singletonKey?: string }) =>
          options?.singletonKey === name
            ? Promise.reject(new Error("wake send refused"))
            : target.send(name, data, options);
      const value = Reflect.get(target, property);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });

describe("a failing loop whose re-wake also fails", () => {
  it(
    "fails the job with the loop's error and logs the refused wake-up",
    async () => {
      const e = await makeEnv({ manifest: { concurrency: 2 } });
      const lines: string[] = [];
      const logs = createLogger({ secrets: [], stream: { write: (line) => void lines.push(line) } });
      try {
        const ghost = await plant(e);
        await Promise.all(Array.from({ length: 25 }, () => plant(e)));
        await admin(async (client) => {
          await client.query("BEGIN");
          await client.query("SET LOCAL session_replication_role = replica");
          await client.query("UPDATE app.operations SET provider_id = 'ghost' WHERE id = $1", [ghost]);
          await client.query("COMMIT");
        });
        await wired(e, new AbortController(), { boss: refusingWakes(queueOf()), logger: logs });
        await queueOf().send(e.queueName, {}, { singletonKey: e.queueName, retryLimit: 0 });
        const failed = async () =>
          (await rows("SELECT state FROM pgboss.job WHERE name = $1", [e.queueName])).some(
            (row) => row.state === "failed",
          );
        expect(await until(failed, 30_000), "the job failed").toBe(true);
        const [job] = await rows("SELECT output::text AS output FROM pgboss.job WHERE name = $1", [
          e.queueName,
        ]);
        expect(job?.output).toContain("no provider");
        expect(job?.output).not.toContain("wake send refused");
        expect(lines.join("\n")).toContain("wake send refused");
      } finally {
        await e.close();
      }
    },
    SLOW,
  );
});

describe("a failing loop of a job", () => {
  it(
    "one loop's failure fails the job only after the other loops end",
    async () => {
      const hold = holdFirst(isCommit);
      const e = await makeEnv({ hold, manifest: { concurrency: 2 } });
      try {
        const good = await plant(e);
        const ghost = await plant(e);
        await admin(async (client) => {
          await client.query("BEGIN");
          await client.query("SET LOCAL session_replication_role = replica");
          await client.query("UPDATE app.operations SET provider_id = 'ghost' WHERE id = $1", [ghost]);
          await client.query("COMMIT");
        });
        await wired(e);
        await queueOf().send(e.queueName, {}, { singletonKey: e.queueName, retryLimit: 0 });
        await called(hold);
        const ghostClaimed = await until(
          async () =>
            (await rows("SELECT state FROM app.operations WHERE id = $1", [ghost]))[0]?.state === "claimed",
          5_000,
        );
        expect(ghostClaimed, "the other loop claimed the operation that fails").toBe(true);
        const open = await rows("SELECT state FROM pgboss.job WHERE name = $1 ORDER BY created_on", [
          e.queueName,
        ]);
        expect(open.map((row) => row.state)).toEqual(["active"]);
        hold.release();
        await until(
          async () =>
            (await rows("SELECT state FROM app.operations WHERE id = $1", [good]))[0]?.state === "published",
          15_000,
        );
        await until(
          async () =>
            (await rows("SELECT state FROM pgboss.job WHERE name = $1", [e.queueName])).some(
              (row) => row.state === "failed",
            ),
          10_000,
        );
        const [job] = await rows("SELECT state, output::text AS output FROM pgboss.job WHERE name = $1", [
          e.queueName,
        ]);
        expect(job).toMatchObject({ state: "failed" });
        expect(job?.output).toContain("no provider");
      } finally {
        hold.release();
        await e.close();
      }
    },
    SLOW,
  );
});

describe("shutdown while loops drain", () => {
  it(
    "shutdown mid-drain leaves no claimed row with a live lease",
    async () => {
      const hold = holdFirst(isPrepare);
      const e = await makeEnv({ hold, manifest: { concurrency: 2 } });
      try {
        const [first, second] = [await plant(e), await plant(e)];
        const closing = await wired(e);
        await queueOf().send(e.queueName, {}, { singletonKey: e.queueName, retryLimit: 0 });
        await called(hold);
        closing.abort();
        hold.release();
        const live = async () =>
          Number(
            (
              await rows(
                `SELECT count(*) AS n FROM app.operations WHERE id = ANY($1) AND state IN ('claimed', 'processing')
                   AND lease_expires_at > now()`,
                [[first, second]],
              )
            )[0]?.n,
          );
        await until(async () => (await live()) === 0, 10_000);
        expect(await live()).toBe(0);
      } finally {
        hold.release();
        await e.close();
      }
    },
    SLOW,
  );
});

// The claim, run by several loops at once as the subscription runs them: each loop takes turns until the queue is idle.
async function drain(e: Env, pool = workerPool()): Promise<void> {
  for (;;) {
    const result = await runTurn({
      pool,
      logger,
      registry: e.registry,
      adapters: e.adapters,
      fetchFor: e.fetchFor,
      credentials: e.credentials,
      queue: e.queueName,
      owner: "loops-test",
      closing: new AbortController().signal,
      boss: queueOf(),
      storage,
    });
    if (result.kind === "idle") return;
  }
}

describe("loops claiming at once", () => {
  const LOOPS = 4;
  const TARGETS = 12;
  it(
    "concurrent loops never claim one target twice",
    async () => {
      const e = await makeEnv();
      try {
        await queueOf().createQueue(e.queueName, { policy: "short", retryLimit: 0 });
        const variants = await Promise.all(Array.from({ length: TARGETS }, () => scheduledIn(e, -30)));
        await admit(e);
        await Promise.all(Array.from({ length: LOOPS }, () => drain(e)));
        expect(await Promise.all(variants.map(stateOf))).toEqual(variants.map(() => "published"));
        expect(e.commits.count).toBe(TARGETS);
        const twice = await rows(
          `SELECT o.id FROM app.operations o JOIN app.operation_attempts a ON a.operation_id = o.id AND a.step = 'commit'
           WHERE o.variant_id = ANY($1) GROUP BY o.id HAVING count(*) > 1`,
          [variants],
        );
        expect(twice).toEqual([]);
      } finally {
        await e.close();
      }
    },
    SLOW,
  );

  it(
    "N loops on a pool of N plus 1 connections finish with no deadlock",
    async () => {
      const e = await makeEnv();
      try {
        await queueOf().createQueue(e.queueName, { policy: "short", retryLimit: 0 });
        const pool = createAppPool(workerPool().options.connectionString ?? "", () => undefined, LOOPS + 1);
        try {
          const variants = await Promise.all(Array.from({ length: TARGETS }, () => scheduledIn(e, -30)));
          await admit(e);
          await Promise.all(Array.from({ length: LOOPS }, () => drain(e, pool)));
          expect(await Promise.all(variants.map(stateOf))).toEqual(variants.map(() => "published"));
        } finally {
          await pool.end();
        }
      } finally {
        await e.close();
      }
    },
    SLOW,
  );
});
