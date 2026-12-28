import { cloneTemplate, readTestEnv, type TestDatabase, withAdminClient } from "@shoutory/db/testing";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { RETENTION_CLASSES } from "../../src/jobs/registry.js";
import { runRetention } from "../../src/jobs/retention.js";
import { createLogger } from "../../src/logging/logger.js";

const env = readTestEnv();
const logger = createLogger({ secrets: [], stream: { write: () => undefined } });
const MINUTE_MS = 60_000;
let db: TestDatabase;

beforeAll(async () => {
  db = await cloneTemplate(env, inject("shoutoryTemplate"));
}, 60_000);
afterAll(() => db.drop());

const rows = <R = Record<string, unknown>>(sql: string, params: unknown[] = []) =>
  withAdminClient(env, db.name, async (a) => (await a.query(sql, params)).rows as R[]);
const run = (now: () => number = Date.now, signal?: AbortSignal) =>
  runRetention({ pool: db.pool("worker"), logger, now, ...(signal ? { signal } : {}) });
const next = async () =>
  (await rows("SELECT value FROM app.instance_settings WHERE key = 'job_retention_next'"))[0]?.value;
// Each read of the clock is five minutes after the one before: two classes fit a run.
const fiveMinutesEachRead = () => {
  let at = 0;
  return () => {
    at += 5 * MINUTE_MS;
    return at;
  };
};

describe("one run of the retention purge", () => {
  it("purges the classes after one that fails, and ends naming the failed one", async () => {
    await rows(
      "INSERT INTO app.worker_heartbeats (worker_id, role, seen_at) VALUES ('gone', 'worker', now() - interval '1 year')",
    );
    await rows("REVOKE DELETE ON app.post_undo FROM shoutory_definer");
    try {
      await expect(run()).rejects.toThrow("app.post_undo");
    } finally {
      await rows("GRANT DELETE ON app.post_undo TO shoutory_definer");
    }
    expect(await rows("SELECT 1 FROM app.worker_heartbeats WHERE worker_id = 'gone'")).toEqual([]);
    expect(await next()).toBe("");
  });

  it("stops between the batches of one class when its time is up, and starts there next time", async () => {
    await rows(
      "UPDATE app.instance_settings SET value = '\"app.rate_buckets\"' WHERE key = 'job_retention_next'",
    );
    await rows(
      `INSERT INTO app.rate_buckets (scope, key, tokens, refilled_at)
       SELECT 'invite', md5(n::text) || md5(n::text), 1, now() - interval '60 days' FROM generate_series(1, 10003) AS n`,
    );
    await run(fiveMinutesEachRead());
    const left = await rows("SELECT count(*)::int AS n FROM app.rate_buckets");
    expect([await next(), left]).toEqual(["app.rate_buckets", [{ n: 3 }]]);
    await rows("DELETE FROM app.rate_buckets");
    await rows("UPDATE app.instance_settings SET value = '\"\"' WHERE key = 'job_retention_next'");
  });

  it("starts no class after twelve minutes, and the next run starts at the first it did not reach", async () => {
    await run(fiveMinutesEachRead());
    expect(await next()).toBe(RETENTION_CLASSES[2]);
    await run(fiveMinutesEachRead());
    expect(await next()).toBe(RETENTION_CLASSES[4]);
    await run(Date.now, AbortSignal.abort());
    expect(await next()).toBe(RETENTION_CLASSES[4]);
  });
});
