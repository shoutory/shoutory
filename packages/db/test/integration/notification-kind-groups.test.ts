import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import {
  cloneTemplate,
  readTestEnv,
  type TestDatabase,
  withAdminClient,
} from "../../src/testing/template.js";

// The kind groups are the one map from a kind of notification to its event group and its defaults: every kind the
// notification check admits has exactly one row, no row names a kind the check refuses, and the defaults are one for a
// whole group, because the preference screen shows one switch for it.
const env = readTestEnv();
let db: TestDatabase;
beforeAll(async () => {
  db = await cloneTemplate(env, inject("shoutoryTemplate"));
});
afterAll(() => db.drop());

async function checkedKinds(): Promise<string[]> {
  const found = await db.pool("owner").query<{ definition: string }>(
    `SELECT pg_get_constraintdef(oid) AS definition FROM pg_constraint
     WHERE conrelid = 'app.notifications'::regclass AND conname = 'notifications_kind_check'`,
  );
  return [...(found.rows[0]?.definition ?? "").matchAll(/'([a-z_0-9]+)'::text/g)]
    .map((match) => match[1] as string)
    .sort();
}

// The table has no policy for a runtime role, so it is read as the administrator.
const readGroups = <T>(sql: string) =>
  withAdminClient(env, db.name, async (client) => (await client.query(sql)).rows as T[]);

describe("every kind of notification and its group", () => {
  it("each kind the notification check admits maps to exactly one group, and no other kind is mapped", async () => {
    const mapped = await readGroups<{ kind: string }>(
      "SELECT kind FROM app.notification_kind_groups ORDER BY kind",
    );
    const kinds = await checkedKinds();
    expect(kinds.length).toBeGreaterThan(20);
    expect(mapped.map((row) => row.kind)).toEqual(kinds);
  });

  it("a group has one default for all its kinds", async () => {
    const found = await readGroups(
      `SELECT event_group FROM app.notification_kind_groups GROUP BY event_group
       HAVING count(DISTINCT (default_in_app, default_email, default_digest)) > 1`,
    );
    expect(found).toEqual([]);
  });
});
