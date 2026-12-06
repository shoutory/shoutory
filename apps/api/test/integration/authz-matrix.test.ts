import { ROLE_PERMISSIONS, WORKSPACE_ROLES } from "@shoutory/core/authz";
import { cloneTemplate, readTestEnv, type TestDatabase, withAdminClient } from "@shoutory/db/testing";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";

const env = readTestEnv();

let db: TestDatabase;
beforeAll(async () => {
  db = await cloneTemplate(env, inject("shoutoryTemplate"));
});
afterAll(() => db.drop());

describe("matrix.ts and the seeded built-in roles hold the same permissions", () => {
  it.each(WORKSPACE_ROLES)("the built-in role %s has exactly the matrix permissions", async (key) => {
    const seeded = await withAdminClient(env, db.name, (admin) =>
      admin.query("SELECT permissions FROM app.roles WHERE workspace_id IS NULL AND key = $1", [key]),
    );
    expect(seeded.rows).toHaveLength(1);
    expect([...seeded.rows[0].permissions].sort()).toEqual([...ROLE_PERMISSIONS[key]].sort());
  });

  // The closed list gains audit.read for the two roles that may read the audit trail and no other built-in role.
  it.each([
    ["owner", true],
    ["admin", true],
    ["editor", false],
    ["approver", false],
    ["viewer", false],
  ] as const)(
    "the built-in role %s holds audit.read: %s, in the matrix and in the seeded row",
    async (key, holds) => {
      const seeded = await withAdminClient(env, db.name, (admin) =>
        admin.query("SELECT permissions FROM app.roles WHERE workspace_id IS NULL AND key = $1", [key]),
      );
      expect((ROLE_PERMISSIONS[key] as readonly string[]).includes("audit.read")).toBe(holds);
      expect((seeded.rows[0].permissions as string[]).includes("audit.read")).toBe(holds);
    },
  );
});
