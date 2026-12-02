import { randomUUID } from "node:crypto";
import type { Client } from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import {
  cloneTemplate,
  readTestEnv,
  type TestDatabase,
  withAdminClient,
} from "../../src/testing/template.js";
import { seedMembers, U, WA } from "../support/members-seed.js";

const env = readTestEnv();

// The table itself refuses a language that is not the shape of an RFC 5646 tag, whatever wrote the row.
let db: TestDatabase;
const admin = <T>(run: (client: Client) => Promise<T>) => withAdminClient(env, db.name, run);
const CHANNEL = randomUUID();

beforeAll(async () => {
  db = await cloneTemplate(env, inject("shoutoryTemplate"));
  await admin(async (client) => {
    await seedMembers(client);
    await client.query(
      `INSERT INTO app.channels (id, workspace_id, provider_id, account_kind, provider_account_id, display_name)
       VALUES ($1, $2, 'fixture-oauth', 'profile', 'locale-ch', 'locale-ch')`,
      [CHANNEL, WA],
    );
  });
});
afterAll(() => db.drop());

const store = (locale: string) =>
  admin(async (client) => {
    const post = (
      await client.query(
        "INSERT INTO app.posts (workspace_id, author_kind, author_id) VALUES ($1, 'user', $2) RETURNING id",
        [WA, U.editor],
      )
    ).rows[0];
    await client.query(
      "INSERT INTO app.post_variants (workspace_id, post_id, channel_id, locale) VALUES ($1, $2, $3, $4)",
      [WA, post.id, CHANNEL, locale],
    );
  });

describe("the language of a variant", () => {
  it.each(["not a tag!", "en_US", "en-", "-en", "en--US", "12-34", "toolonglanguage", "en-toolongsubtag"])(
    "the table refuses %j, which is not the shape of a language tag",
    async (locale) => {
      await expect(store(locale)).rejects.toMatchObject({ code: "23514" });
    },
  );

  it.each([
    "en-us",
    "zh-hant-tw",
    "ar",
    "sr-latn-rs",
    "de-de-u-co-phonebk",
    "es-419",
    "en-x-priv",
    "abcdefgh",
  ])("the table keeps %j once Intl.getCanonicalLocales has spelled it", async (given) => {
    const [canonical] = Intl.getCanonicalLocales(given);
    await expect(store(canonical as string)).resolves.toBeUndefined();
  });
});
