import { randomUUID } from "node:crypto";
import type { Client } from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import {
  cloneTemplate,
  readTestEnv,
  type TestDatabase,
  withAdminClient,
} from "../../src/testing/template.js";
import { asUser, attempt } from "../support/members-seed.js";

const env = readTestEnv();
let db: TestDatabase;
const admin = <T>(run: (client: Client) => Promise<T>) => withAdminClient(env, db.name, run);

beforeAll(async () => {
  db = await cloneTemplate(env, inject("shoutoryTemplate"));
});
afterAll(() => db.drop());

const ENVELOPE = {
  formatVersion: 1,
  keyId: "k1",
  iv: Buffer.alloc(12, 1).toString("base64"),
  ciphertext: Buffer.alloc(24, 2).toString("base64"),
  tag: Buffer.alloc(16, 3).toString("base64"),
  wrapIv: Buffer.alloc(12, 4).toString("base64"),
  wrapTag: Buffer.alloc(16, 5).toString("base64"),
  wrappedDek: Buffer.alloc(32, 6).toString("base64"),
  generation: 1,
};
const insert = (key: string, value: unknown) =>
  admin((client) =>
    client.query(
      "INSERT INTO app.instance_settings (key, value) VALUES ($1, $2::jsonb) ON CONFLICT (key) DO NOTHING",
      [key, JSON.stringify(value)],
    ),
  );
const code = async (run: Promise<unknown>) =>
  (await run.then(
    () => "ok",
    (error: { code?: string }) => error.code,
  )) as string;

describe("the instance settings table after the social keys", () => {
  it.each([
    ["the Google client id as text", "social_google_client_id", "client-id-db-1"],
    ["the GitHub client id as text", "social_github_client_id", "client-id-db-2"],
    ["the Google client secret as an envelope", "social_google_client_secret", ENVELOPE],
    ["the GitHub client secret as an envelope", "social_github_client_secret", ENVELOPE],
  ])("accepts %s", async (_name, key, value) => {
    expect(await code(insert(key, value))).toBe("ok");
  });

  it.each([
    ["an unknown key", "social_apple_client_id", "client-id-db-3"],
    ["a client id that is not text", "social_google_client_id", { nested: true }],
    ["a client secret that is plain text", "social_google_client_secret", "plaintext-secret-db-1"],
    ["a client secret envelope with a missing field", "social_github_client_secret", { keyId: "k1" }],
  ])("refuses %s", async (_name, key, value) => {
    await admin((client) => client.query("DELETE FROM app.instance_settings WHERE key LIKE 'social_%'"));
    // The check is the new one, not the old closed list: a valid social row passes it.
    expect(await code(insert("social_google_client_id", "client-id-db-0"))).toBe("ok");
    expect(await code(insert(key, value))).toBe("23514");
  });

  it("is still not writable for a social key through the signup setter", async () => {
    const outcome = await code(
      admin((client) =>
        client.query("SELECT app.instance_setting_set('social_google_client_id', '\"x\"'::jsonb, $1, $2)", [
          randomUUID(),
          Buffer.alloc(32),
        ]),
      ),
    );
    expect(outcome).toMatch(/^(42501|22023)$/);
  });
});

describe("one provider identity belongs to one account row", () => {
  it("refuses a second row with the same provider and account id, even for another user", async () => {
    const users = await admin(async (client) => {
      const ids: string[] = [];
      for (const email of ["social-index-1@example.test", "social-index-2@example.test"]) {
        ids.push(
          (
            await client.query(
              "INSERT INTO auth.\"user\" (name, email, email_verified) VALUES ('T', $1, true) RETURNING id",
              [email],
            )
          ).rows[0].id,
        );
      }
      return ids;
    });
    const plant = (userId: string) =>
      admin((client) =>
        client.query(
          "INSERT INTO auth.account (account_id, provider_id, user_id) VALUES ('provider-sub-db-1', 'google', $1)",
          [userId],
        ),
      );
    expect(await code(plant(users[0] ?? ""))).toBe("ok");
    expect(await code(plant(users[1] ?? ""))).toBe("23505");
  });

  it("the unique index exists on the provider and account id and is valid", async () => {
    const found = await admin(
      async (client) =>
        (
          await client.query(
            `SELECT i.indisvalid, i.indisunique FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
            JOIN pg_class t ON t.oid = i.indrelid JOIN pg_namespace n ON n.oid = t.relnamespace
           WHERE n.nspname = 'auth' AND t.relname = 'account' AND i.indisunique AND NOT i.indisprimary
             AND (SELECT array_agg(a.attname::text ORDER BY k.ord) FROM unnest(i.indkey) WITH ORDINALITY k(attnum, ord)
                  JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = k.attnum) = ARRAY['provider_id', 'account_id']`,
          )
        ).rows,
    );
    expect(found).toEqual([{ indisvalid: true, indisunique: true }]);
  });
});

describe("the social credential definers", () => {
  it("refuse a caller who is not an instance admin and write nothing", async () => {
    const outcome = await attempt(
      db.pool("app"),
      asUser(randomUUID()),
      "SELECT app.social_provider_set('google', 'client-id-db-9', $1::jsonb, $2, $3)",
      [JSON.stringify(ENVELOPE), randomUUID(), Buffer.alloc(32)],
    );
    expect((outcome.error as { code?: string } | undefined)?.code).toBe("42501");
    const rows = await admin(
      async (client) =>
        (
          await client.query(
            "SELECT key FROM app.instance_settings WHERE value = '\"client-id-db-9\"'::jsonb",
          )
        ).rows,
    );
    expect(rows).toEqual([]);
  });

  it("make the runtime reader executable by the auth role only", async () => {
    const found = await admin(
      async (client) =>
        (
          await client.query(
            `SELECT has_function_privilege('public', 'app.social_providers_runtime()', 'EXECUTE') AS public,
               has_function_privilege('shoutory_app', 'app.social_providers_runtime()', 'EXECUTE') AS app,
               has_function_privilege('shoutory_worker', 'app.social_providers_runtime()', 'EXECUTE') AS worker,
               has_function_privilege('shoutory_auth', 'app.social_providers_runtime()', 'EXECUTE') AS auth`,
          )
        ).rows[0],
    );
    expect(found).toEqual({ public: false, app: false, worker: false, auth: true });
  });
});
