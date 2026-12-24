import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { cloneTemplate, readTestEnv, type TestDatabase } from "../../src/testing/template.js";

const env = readTestEnv();

describe("what the definer role reads of auth.user", () => {
  let db: TestDatabase;
  beforeAll(async () => {
    db = await cloneTemplate(env, inject("shoutoryTemplate"));
  });
  afterAll(() => db.drop());

  // The definer role reads these columns of auth.user and no others.
  const DEFINER_USER_COLUMNS = [
    "created_at",
    "email",
    "email_verified",
    "id",
    "image",
    "known_browser_epoch",
    "last_sign_in_at",
    "name",
    "suspended_at",
    "two_factor_enabled",
  ];

  it("the definer role holds column SELECT on exactly the matrix columns of auth.user", async () => {
    const found = await db.pool("owner").query(
      `SELECT a.attname FROM pg_attribute a
     WHERE a.attrelid = 'auth."user"'::regclass AND a.attnum > 0 AND NOT a.attisdropped
       AND has_column_privilege('shoutory_definer', a.attrelid, a.attnum, 'SELECT')
     ORDER BY a.attname`,
    );
    expect(found.rows.map((row) => row.attname)).toEqual(DEFINER_USER_COLUMNS);
  });

  it("the definer is refused on a column outside the matrix with permission denied", async () => {
    const client = await db.pool("owner").connect();
    try {
      await client.query("BEGIN");
      await client.query("SET LOCAL ROLE shoutory_definer");
      const read = client.query(`SELECT updated_at FROM auth."user"`);
      await expect(read).rejects.toMatchObject({ code: "42501" });
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });
});
