import { cloneTemplate, readTestEnv, type TestDatabase } from "@shoutory/db/testing";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { createBoss } from "../../src/jobs/boss.js";
import { EXPECTED_RIGHTS, heldRights } from "../support/queue-rights.js";

const env = readTestEnv();

let db: TestDatabase;
beforeAll(async () => {
  db = await cloneTemplate(env, inject("shoutoryTemplate"));
});
afterAll(() => db.drop());

describe("the worker role's rights on the queue's schema", () => {
  it("holds on every table what it needs and no more", async () => {
    expect(await heldRights(db)).toEqual(EXPECTED_RIGHTS);
  });

  it("is refused when it repoints a queue", async () => {
    // Rolled back, so a statement that is wrongly allowed leaves nothing for the tests after it.
    const worker = await db.pool("worker").connect();
    try {
      await worker.query("BEGIN");
      await expect(worker.query("UPDATE pgboss.queue SET table_name = 'job_i1'")).rejects.toMatchObject({
        code: "42501",
      });
    } finally {
      await worker.query("ROLLBACK");
      worker.release();
    }
  });

  it("gets nothing on a table created later", async () => {
    await db.pool("owner").query("CREATE TABLE pgboss.later_release (x int)");
    expect((await heldRights(db)).later_release).toEqual({ rights: [], inserts: [], updates: [] });
    await db.pool("owner").query("DROP TABLE pgboss.later_release");
  });

  it("leaves the definer role its read of the job table", async () => {
    const { rows } = await db
      .pool("owner")
      .query("SELECT has_table_privilege('shoutory_definer', 'pgboss.job', 'SELECT') AS held");
    expect(rows).toEqual([{ held: true }]);
  });
});

describe("the worker role's queue client", () => {
  // The owner installed the queue schema and queues; the runtime role needs DML and function EXECUTE only.
  it("starts, sends, works and supervises as shoutory_worker, which holds no DDL privilege", async () => {
    const errors: Error[] = [];
    const boss = createBoss(db.url("worker"), (error) => errors.push(error));
    try {
      await boss.start();
      const seen = new Promise<unknown>((resolve) => {
        void boss.work<{ class: string }>("purge_expired", async ([job]) => resolve(job?.data));
      });
      await boss.send("purge_expired", { class: "outbox" });
      expect(await seen).toEqual({ class: "outbox" });
      await boss.supervise();
      expect(errors).toEqual([]);
    } finally {
      await boss.stop({ graceful: false });
    }
    const worker = db.pool("worker");
    await expect(worker.query("CREATE TABLE pgboss.ddl_probe (x int)")).rejects.toMatchObject({
      code: "42501",
    });
    await expect(worker.query("CREATE SCHEMA ddl_probe")).rejects.toMatchObject({ code: "42501" });
  });

  it("sets and drops a schedule as shoutory_worker", async () => {
    const boss = createBoss(db.url("worker"), () => undefined);
    try {
      await boss.start();
      await boss.schedule("purge_expired", "41 2 * * *", {}, { missed: "once" });
      await boss.unschedule("purge_expired");
    } finally {
      await boss.stop({ graceful: false });
    }
  });

  it("opens its sessions with a minute for an idle transaction and half a minute for a statement", async () => {
    const boss = createBoss(db.url("worker"), () => undefined);
    try {
      await boss.start();
      const { rows } = await boss
        .getDb()
        .executeSql(
          "SELECT current_setting('idle_in_transaction_session_timeout') AS idle, current_setting('statement_timeout') AS stmt",
        );
      expect([rows[0].idle, rows[0].stmt]).toEqual(["1min", "30s"]);
    } finally {
      await boss.stop({ graceful: false });
    }
  });
});
