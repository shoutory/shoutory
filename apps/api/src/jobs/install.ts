import pg from "pg";
import { PgBoss } from "pg-boss";
import { ADMIT_QUEUE, JOB_QUEUES, PROVIDER_QUEUE_OPTIONS } from "./registry.js";

// This file imports no workspace package: the test setup that installs the template database loads it
// outside the `@shoutory/source` resolve condition, where a workspace import would need a built `dist`.

// `bam` holds commands the owner's migration runs, so the worker only reads it; its column updates are those
// the library's upkeep sets (https://pgboss.io/install#runtime-roles, read 2026-12-26). It inserts queue rows
// because the library's scheduler makes its own queue at every start. A table a later release adds gets
// nothing until it is named here. EXECUTE is not left with PUBLIC in this database; the definer role reads
// the job table for the readiness lag.
const GRANTS = `
  GRANT USAGE ON SCHEMA pgboss TO shoutory_worker, shoutory_definer;
  ALTER DEFAULT PRIVILEGES IN SCHEMA pgboss
    REVOKE SELECT, INSERT, UPDATE, DELETE ON TABLES FROM shoutory_worker;
  REVOKE ALL PRIVILEGES ON ALL TABLES IN SCHEMA pgboss FROM shoutory_worker;
  GRANT SELECT ON pgboss.bam, pgboss.queue, pgboss.queue_stats, pgboss.subscription, pgboss.version,
    pgboss.warning TO shoutory_worker;
  GRANT SELECT, INSERT, UPDATE, DELETE ON pgboss.instance, pgboss.job, pgboss.job_common, pgboss.schedule
    TO shoutory_worker;
  GRANT SELECT, DELETE ON pgboss.job_dependency TO shoutory_worker;
  GRANT INSERT ON pgboss.queue TO shoutory_worker;
  GRANT UPDATE (cron_on, flow_on, monitor_backoff_on, reindex_on) ON pgboss.version TO shoutory_worker;
  GRANT UPDATE (active_count, blocked_count, deferred_count, failed_count, maintain_on, monitor_claim_on,
    monitor_on, queued_count, ready_count, ready_history, retained_count, retained_on, singletons_active,
    total_count) ON pgboss.queue TO shoutory_worker;
  GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA pgboss TO shoutory_worker;
  ALTER DEFAULT PRIVILEGES IN SCHEMA pgboss GRANT EXECUTE ON FUNCTIONS TO shoutory_worker;
  GRANT SELECT ON pgboss.job TO shoutory_definer;`;
const INSTALL_POOL_MAX = 2;
const CONNECT_TIMEOUT_MS = 5_000;
const APPLICATION = "shoutory-migrate";
const QUEUE_LOCK_WAIT = "10s";

async function asOwner<T>(ownerUrl: string, run: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({
    connectionString: ownerUrl,
    application_name: APPLICATION,
    connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
  });
  const failures: Error[] = [];
  client.on("error", (error) => failures.push(error));
  await client.connect();
  let result: T;
  try {
    result = await run(client);
  } finally {
    await client.end();
  }
  if (failures[0]) throw failures[0];
  return result;
}

// The library builds SQL the owner runs from the `table_name` of a partitioned queue's row, and no queue of
// ours is partitioned or has a table of its own. The first such row, read under a lock that waits for a write
// under way.
async function firstForeignQueue(client: pg.Client): Promise<string | undefined> {
  await client.query("BEGIN");
  await client.query(`SET LOCAL lock_timeout = '${QUEUE_LOCK_WAIT}'`);
  // An older release left the worker wider rights; they are narrowed here, whatever the check finds.
  await client.query(GRANTS);
  await client.query("REVOKE INSERT, UPDATE ON pgboss.queue FROM shoutory_worker");
  await client.query("LOCK TABLE pgboss.queue IN SHARE MODE");
  const { rows } = await client.query<{ name: string }>(
    "SELECT name FROM pgboss.queue WHERE partition OR table_name <> 'job_common' ORDER BY name LIMIT 1",
  );
  await client.query("COMMIT");
  return rows[0]?.name;
}

// Before the library migrates an installed queue schema. A wait that runs out rolls everything back; a refused
// row leaves the worker without its write until a later run grants it again.
async function refuseForeignQueues(ownerUrl: string): Promise<boolean> {
  const { installed, name } = await asOwner(ownerUrl, async (client) => {
    const { rows } = await client.query("SELECT to_regclass('pgboss.queue') IS NOT NULL AS installed");
    const installed = rows[0]?.installed === true;
    return { installed, name: installed ? await firstForeignQueue(client) : undefined };
  });
  if (name !== undefined) {
    throw new Error(
      `the queue ${JSON.stringify(name)} is marked as partitioned or names a table of its own, which ` +
        "Shoutory never does. The database migrations are applied, the job queue is not upgraded and the " +
        "worker may not write to its queues, so a worker that starts now stops. Mend that row of " +
        "pgboss.queue, then run `shoutory migrate` again.",
    );
  }
  return installed;
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

// Without its writes a running worker stops its upkeep and a starting one stops, so a step that fails gives
// them back.
async function giveBackRights(ownerUrl: string, cause: unknown): Promise<void> {
  try {
    await asOwner(ownerUrl, (client) => client.query(GRANTS));
  } catch (error) {
    throw new AggregateError(
      [cause, error],
      `${messageOf(cause)}; and the worker's rights could not be given back: ${messageOf(error)}`,
    );
  }
}

async function upgradeQueues(ownerUrl: string, providerQueues: readonly string[]): Promise<void> {
  const failures: Error[] = [];
  const boss = new PgBoss({
    connectionString: ownerUrl,
    application_name: APPLICATION,
    max: INSTALL_POOL_MAX,
    connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
    migrate: true,
    supervise: false,
    schedule: false,
    registerInstance: false,
  });
  boss.on("error", (error) => failures.push(error));
  await boss.start();
  try {
    // No library retries: the ledger decides retries.
    for (const name of Object.keys(JOB_QUEUES)) await boss.createQueue(name, { retryLimit: 0 });
    for (const name of [ADMIT_QUEUE, ...providerQueues]) await boss.createQueue(name, PROVIDER_QUEUE_OPTIONS);
    await boss.getDb().executeSql(GRANTS);
  } finally {
    await boss.stop({ graceful: true });
  }
  if (failures[0]) throw failures[0];
}

export async function installJobs(ownerUrl: string, providerQueues: readonly string[] = []): Promise<void> {
  const installed = await refuseForeignQueues(ownerUrl);
  try {
    await upgradeQueues(ownerUrl, providerQueues);
  } catch (error) {
    if (installed) await giveBackRights(ownerUrl, error);
    throw error;
  }
}
