import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import {
  cloneTemplate,
  readTestEnv,
  type TestDatabase,
  withAdminClient,
} from "../../src/testing/template.js";

const env = readTestEnv();

// The ledger keeps its own buckets in the same table under these names and sets its own limits; every other scope
// the check allows is a throttle scope and needs a row in the limits function.
const LEDGER_SCOPES = ["account", "chat", "webhook", "instance", "app"];

let db: TestDatabase;
beforeAll(async () => {
  db = await cloneTemplate(env, inject("shoutoryTemplate"));
}, 60_000);
afterAll(() => db.drop());

describe("the scopes of the throttle buckets", () => {
  it("give every scope of the check, except the ledger's, a limit row, and name no scope twice", async () => {
    const { allowed, limited } = await withAdminClient(env, db.name, async (client) => {
      const definition = (
        await client.query<{ def: string }>(
          "SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'rate_buckets_scope_check'",
        )
      ).rows[0]?.def;
      const names = [...(definition ?? "").matchAll(/'([a-z_]+)'::text/g)].map((match) => match[1] ?? "");
      const missing = await client.query<{ name: string }>(
        "SELECT n AS name FROM unnest($1::text[]) AS n WHERE NOT EXISTS (SELECT 1 FROM app.bucket_limits(n))",
        [names],
      );
      return { allowed: names, limited: missing.rows.map((row) => row.name) };
    });
    expect(allowed.length).toBeGreaterThan(40);
    expect(new Set(allowed).size).toBe(allowed.length);
    expect(limited.toSorted()).toEqual(LEDGER_SCOPES.toSorted());
  });

  it("no longer allow the scope that never had a limit", async () => {
    const result = await withAdminClient(env, db.name, async (client) => {
      const definition = (
        await client.query<{ def: string }>(
          "SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'rate_buckets_scope_check'",
        )
      ).rows[0]?.def;
      return definition ?? "";
    });
    expect(result).not.toContain("api_principal");
  });
});
