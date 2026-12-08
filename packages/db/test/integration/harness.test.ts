import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import {
  cloneTemplate,
  createTemplate,
  dropDatabase,
  readTestEnv,
  type TestDatabase,
  withAdminClient,
} from "../../src/testing/template.js";

const env = readTestEnv();

describe("test database harness", () => {
  let first: TestDatabase;
  let second: TestDatabase;
  let extra: TestDatabase;

  beforeAll(async () => {
    first = await cloneTemplate(env, inject("shoutoryTemplate"));
    second = await cloneTemplate(env, inject("shoutoryTemplate"));
    extra = await cloneTemplate(env, inject("shoutoryTemplate"));
  });

  afterAll(async () => {
    await first.drop();
    await second.drop();
  });

  it("gives every clone its own database", async () => {
    const asApp = await first.pool("app").query("SELECT current_database() AS db");
    expect(asApp.rows[0]).toEqual({ db: first.name });
    expect(first.name).not.toEqual(second.name);
    expect(first.name).not.toEqual(inject("shoutoryTemplate"));
  });

  // The clone is made in the hook (30 s), not in the test (5 s): CREATE DATABASE ... TEMPLATE copies the template
  // files and waits for checkpoints, which is slow while many test files clone at once.
  it("drops a clone so a later run starts clean, and then hands out no pool for it", async () => {
    await extra.drop();
    const found = await first
      .pool("owner")
      .query("SELECT 1 FROM pg_database WHERE datname = $1", [extra.name]);
    expect(found.rowCount).toBe(0);
    // A pool opened after the drop began would connect to a database that is about to disappear and die with an
    // unhandled 57P01 when the drop terminates it.
    expect(() => extra.pool("app")).toThrow("dropped");
  });

  it("fails the run when the database is unreachable instead of skipping", async () => {
    const unreachable = { ...env, adminUrl: "postgres://postgres:unused@127.0.0.1:1/postgres" };
    await expect(createTemplate(unreachable)).rejects.toThrow();
    await expect(dropDatabase(unreachable, "shoutory_test_none")).rejects.toThrow();
  });

  it.each([["SHOUTORY_TEST_ADMIN_URL"], ["SHOUTORY_DATABASE_URL_APP"]])(
    "refuses to run without %s",
    (name) => {
      const missing = { ...process.env, [name]: undefined };
      expect(() => readTestEnv(missing)).toThrow(name);
    },
  );
});

// node-postgres reports a connection the server ends as an 'error' event on its pool, and an event with no listener is an
// uncaught exception (https://node-postgres.com/apis/pool, "Events" > "error").
describe("dropping a clone", () => {
  const exists = (name: string) =>
    withAdminClient(
      env,
      "postgres",
      async (client) =>
        (await client.query("SELECT 1 FROM pg_database WHERE datname = $1", [name])).rowCount === 1,
    );

  it("rejects the drop with a pool error that is not the drop's own termination", async () => {
    const doomed = await cloneTemplate(env, inject("shoutoryTemplate"));
    const failure = new Error("pool broke for another reason");
    doomed.pool("app").emit("error", failure);
    await expect(doomed.drop()).rejects.toBe(failure);
    expect(await exists(doomed.name)).toBe(false);
  });

  it("expects a 57P01 that arrives once the drop began and does not fail it", async () => {
    const doomed = await cloneTemplate(env, inject("shoutoryTemplate"));
    const pool = doomed.pool("app");
    const dropping = doomed.drop();
    pool.emit("error", Object.assign(new Error("terminating connection"), { code: "57P01" }));
    await expect(dropping).resolves.toBeUndefined();
  });
});
