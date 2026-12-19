import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { createAppPool } from "../../src/pool.js";
import { cloneTemplate, readTestEnv, type TestDatabase } from "../../src/testing/template.js";

const env = readTestEnv();
let db: TestDatabase;

beforeAll(async () => {
  db = await cloneTemplate(env, inject("shoutoryTemplate"));
});
afterAll(() => db.drop());

describe("the process name in pg_stat_activity", () => {
  it("is the name given to the app pool, so a phase can class its traffic by process", async () => {
    const pool = createAppPool(db.url("app"), () => undefined, 2, "shoutory-api");
    try {
      const row = (
        await pool.query("SELECT application_name FROM pg_stat_activity WHERE pid = pg_backend_pid()")
      ).rows[0];
      expect(row.application_name).toBe("shoutory-api");
    } finally {
      await pool.end();
    }
  });
});

describe("the bounds every app pool session starts with", () => {
  it("a session leaves with a minute for an idle transaction and half a minute for a statement", async () => {
    const pool = createAppPool(db.url("app"), () => undefined, 1);
    try {
      const row = (
        await pool.query(
          "SELECT current_setting('idle_in_transaction_session_timeout') AS idle, current_setting('statement_timeout') AS stmt",
        )
      ).rows[0];
      expect([row.idle, row.stmt]).toEqual(["1min", "30s"]);
    } finally {
      await pool.end();
    }
  });
});
