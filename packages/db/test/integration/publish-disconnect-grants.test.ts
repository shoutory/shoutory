import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import {
  cloneTemplate,
  readTestEnv,
  type TestDatabase,
  withAdminClient,
} from "../../src/testing/template.js";

const env = readTestEnv();

let db: TestDatabase;
const rows = (sql: string, params: unknown[] = []) =>
  withAdminClient(env, db.name, async (client) => (await client.query(sql, params)).rows);
beforeAll(async () => {
  db = await cloneTemplate(env, inject("shoutoryTemplate"));
});
afterAll(() => db.drop());

describe("the notifications table", () => {
  it("the app role reads it and cannot write it", async () => {
    const [table] = await rows(
      `SELECT has_table_privilege('shoutory_app', c.oid, 'INSERT') AS app_insert,
         has_table_privilege('shoutory_app', c.oid, 'UPDATE') AS app_update,
         has_table_privilege('shoutory_app', c.oid, 'DELETE') AS app_delete,
         has_table_privilege('shoutory_app', c.oid, 'SELECT') AS app_select
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'app' AND c.relname = 'notifications'`,
    );
    expect(table).toEqual({
      app_insert: false,
      app_update: false,
      app_delete: false,
      app_select: true,
    });
  });
});
