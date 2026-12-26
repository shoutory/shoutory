import { readFile } from "node:fs/promises";
import { migrateDatabase } from "@shoutory/db/migrate";
import { emptyDatabase, readTestEnv, type TestDatabase } from "@shoutory/db/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { migrateCommand } from "../../src/cli/migrate.js";
import { EXPECTED_RIGHTS, heldRights } from "../support/queue-rights.js";

const env = readTestEnv();
// An installation as the previous release left it: the queue library's schema 46 and the grants given then.
const SCHEMA_46 = new URL("../fixtures/pgboss-schema-46.sql", import.meta.url);
const QUEUE = "purge_expired";

let db: TestDatabase;
beforeEach(async () => {
  db = await emptyDatabase(env);
  await migrateDatabase(db.url("owner"));
  await db.pool("owner").query(await readFile(SCHEMA_46, "utf8"));
});
afterEach(() => db.drop());

const migrate = () => migrateCommand({ SHOUTORY_DATABASE_URL_OWNER: db.url("owner") }, () => undefined);
const value = async (sql: string): Promise<unknown> =>
  (await db.pool("owner").query<{ value: unknown }>(`SELECT (${sql}) AS value`)).rows[0]?.value;
const schemaVersion = () => value("SELECT version FROM pgboss.version");
const workerHolds = (table: string, right: string) =>
  value(`has_table_privilege('shoutory_worker', 'pgboss.${table}', '${right}')`);
const writesQueues = async () => [
  await workerHolds("queue", "INSERT"),
  await value("has_any_column_privilege('shoutory_worker', 'pgboss.queue', 'UPDATE')"),
];

describe("shoutory migrate over an installation on queue schema 46", { timeout: 60_000 }, () => {
  it("reaches schema 48, takes the old grants away and keeps the queued job and the schedule", async () => {
    const owner = db.pool("owner");
    await owner.query(`INSERT INTO pgboss.job (name, data) VALUES ('${QUEUE}', '{"class":"outbox"}')`);
    await owner.query(`INSERT INTO pgboss.schedule (name, cron) VALUES ('${QUEUE}', '41 2 * * *')`);
    expect([await schemaVersion(), await workerHolds("bam", "INSERT")]).toEqual([46, true]);
    await migrate();
    expect([await schemaVersion(), await workerHolds("bam", "INSERT")]).toEqual([48, false]);
    const tableDefaults = `SELECT count(*)::int FROM pg_default_acl WHERE defaclobjtype = 'r'
      AND defaclnamespace = 'pgboss'::regnamespace AND defaclacl::text LIKE '%shoutory_worker%'`;
    expect(await value(tableDefaults)).toBe(0);
    expect(await value("SELECT count(*)::int FROM pgboss.job")).toBe(1);
    expect(await value("SELECT count(*)::int FROM pgboss.schedule")).toBe(1);
    expect(await heldRights(db)).toEqual(EXPECTED_RIGHTS);
  });

  it("gives the worker its rights back when the library's step fails, and tells that failure", async () => {
    await db.pool("owner").query("ALTER TABLE pgboss.version ADD CONSTRAINT held_back CHECK (version < 47)");
    await expect(migrate()).rejects.toThrow("held_back");
    expect(await schemaVersion()).toBe(46);
    expect(await heldRights(db)).toEqual(EXPECTED_RIGHTS);
  });

  it("tells both failures when the rights cannot be given back either", async () => {
    // The first queue the install creates moves a table the grants name, so granting fails, then and again.
    await db.pool("owner").query(`
      CREATE FUNCTION pgboss.move_warning() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
        IF to_regclass('pgboss.warning') IS NOT NULL THEN ALTER TABLE pgboss.warning RENAME TO moved; END IF;
        RETURN NEW; END $$;
      CREATE TRIGGER move_warning BEFORE INSERT ON pgboss.queue
        FOR EACH ROW EXECUTE FUNCTION pgboss.move_warning()`);
    await expect(migrate()).rejects.toThrow(/pgboss\.warning.*could not be given back.*pgboss\.warning/s);
  });

  it.each([
    ["is marked as partitioned", "partition = true", "partition = false"],
    ["names a table of its own", "table_name = 'job_i1'", "table_name = 'job_common'"],
  ])("refuses while a queue %s, then completes once the row is mended", async (_title, broken, mended) => {
    await db.pool("owner").query(`UPDATE pgboss.queue SET ${broken} WHERE name = '${QUEUE}'`);
    const refused = `"${QUEUE}".*database migrations are applied.*queue is not upgraded.*run .shoutory migrate. again`;
    await expect(migrate()).rejects.toThrow(new RegExp(refused, "s"));
    expect([await schemaVersion(), ...(await writesQueues())]).toEqual([46, false, false]);
    // Everything else is already as narrow as it will be.
    const queue = { rights: ["SELECT"], inserts: [], updates: [] };
    expect(await heldRights(db)).toEqual({ ...EXPECTED_RIGHTS, queue });
    await db.pool("owner").query(`UPDATE pgboss.queue SET ${mended} WHERE name = '${QUEUE}'`);
    await migrate();
    expect(await schemaVersion()).toBe(48);
  });
});

describe("shoutory migrate after the worker added a queue", { timeout: 60_000 }, () => {
  it("refuses by name a row that is partitioned and names another table", async () => {
    await migrate();
    await db.pool("worker").query(
      `INSERT INTO pgboss.queue (name, policy, retry_limit, retry_delay, retry_backoff, expire_seconds,
         retention_seconds, deletion_seconds, partition, table_name)
       VALUES ('planted', 'standard', 0, 0, false, 900, 1209600, 604800, true, 'job_i1')`,
    );
    await expect(migrate()).rejects.toThrow('"planted"');
  });
});

describe("shoutory migrate while the queues are being written", { timeout: 60_000 }, () => {
  const waiting = () =>
    value(`SELECT count(*)::int FROM pg_locks
      WHERE relation = 'pgboss.queue'::regclass AND mode = 'ShareLock' AND NOT granted`);
  const outcome = () =>
    migrate().then(
      () => "migrated",
      (error: Error) => error.message,
    );
  async function duringAWrite(run: (commit: () => Promise<unknown>) => Promise<void>): Promise<void> {
    const writer = await db.pool("worker").connect();
    try {
      await writer.query("BEGIN");
      await writer.query(`UPDATE pgboss.queue SET table_name = 'job_i1' WHERE name = '${QUEUE}'`);
      await run(() => writer.query("COMMIT"));
    } finally {
      await writer.query("ROLLBACK");
      writer.release();
    }
  }

  it("waits for the write under way, then refuses what it wrote", async () => {
    await duringAWrite(async (commit) => {
      const ended = outcome();
      await expect.poll(waiting, { timeout: 15_000 }).toBe(1);
      await commit();
      expect(await ended).toContain(QUEUE);
      expect(await schemaVersion()).toBe(46);
    });
  });

  it("gives up after a bounded wait and takes nothing from the worker", async () => {
    await duringAWrite(async () => {
      const began = Date.now();
      expect(await outcome()).toContain("lock timeout");
      // Our own bound of ten seconds, not the half minute the queue library allows itself later.
      expect(Date.now() - began).toBeLessThan(20_000);
      expect([await schemaVersion(), ...(await writesQueues())]).toEqual([46, true, true]);
    });
  });
});
