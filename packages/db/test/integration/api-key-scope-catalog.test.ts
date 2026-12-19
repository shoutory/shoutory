import { permissionsOfScopes, SCOPES, type Scope } from "@shoutory/core/authz/scopes";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import {
  cloneTemplate,
  readTestEnv,
  type TestDatabase,
  withAdminClient,
} from "../../src/testing/template.js";

const env = readTestEnv();
let db: TestDatabase;
beforeAll(async () => {
  db = await cloneTemplate(env, inject("shoutoryTemplate"));
}, 60_000);
afterAll(() => db.drop());

describe("the scope list the database enforces", () => {
  it("is the list of the one scope map, code for code", async () => {
    const definitions = await withAdminClient(env, db.name, async (client) =>
      (
        await client.query<{ def: string }>(
          `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint
           WHERE conrelid = 'app.api_keys'::regclass AND contype = 'c' AND pg_get_constraintdef(oid) LIKE '%posts:read%'`,
        )
      ).rows.map((row) => row.def),
    );
    expect(definitions).toHaveLength(1);
    const listed = [...(definitions[0] ?? "").matchAll(/'([a-z_]+:[a-z_]+)'/g)].map(
      (match) => match[1] ?? "",
    );
    expect(listed.sort()).toEqual([...SCOPES].sort());
  });

  it("expands to the same permission codes as the one scope map, alone and together", async () => {
    const asked: Scope[][] = [
      ...SCOPES.map((scope) => [scope]),
      [...SCOPES],
      ["posts:create", "posts:schedule"],
    ];
    const answers = await withAdminClient(env, db.name, async (client) =>
      Promise.all(
        asked.map(
          async (scopes) =>
            (
              await client.query<{ codes: string[] }>("SELECT app.api_key_scope_permissions($1) AS codes", [
                scopes,
              ])
            ).rows[0]?.codes,
        ),
      ),
    );
    expect(answers).toEqual(asked.map((scopes) => permissionsOfScopes(scopes)));
  });
});
