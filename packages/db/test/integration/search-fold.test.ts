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

let db: TestDatabase;
const admin = <T>(run: (client: Client) => Promise<T>) => withAdminClient(env, db.name, run);

beforeAll(async () => {
  db = await cloneTemplate(env, inject("shoutoryTemplate"));
});
afterAll(() => db.drop());

const seedChannel = (id: string) =>
  admin(async (client) => {
    await seedMembers(client);
    await client.query(
      `INSERT INTO app.channels (id, workspace_id, provider_id, account_kind, provider_account_id, display_name)
       VALUES ($1, $2, 'fixture-oauth', 'profile', 'fold-ch', 'fold-ch')`,
      [id, WA],
    );
  });

describe("the stored search text", () => {
  const CHANNEL = randomUUID();
  beforeAll(() => seedChannel(CHANNEL));

  it("each generated column is the fold of its source after an insert and after an update", async () => {
    const found = await admin(async (client) => {
      const idea = (
        await client.query(
          "INSERT INTO app.ideas (workspace_id, title, body, created_by) VALUES ($1, 'ـأَحْمَد', 'Body ٣', $2) RETURNING id",
          [WA, U.editor],
        )
      ).rows[0];
      const post = (
        await client.query(
          "INSERT INTO app.posts (workspace_id, author_kind, author_id) VALUES ($1, 'user', $2) RETURNING id",
          [WA, U.editor],
        )
      ).rows[0];
      const variant = (
        await client.query(
          `INSERT INTO app.post_variants (workspace_id, post_id, channel_id, "text", parts)
           VALUES ($1, $2, $3, 'Hello ة', '[{"kind": "thread_reply", "text": "إِحمد"}]') RETURNING id`,
          [WA, post.id, CHANNEL],
        )
      ).rows[0];
      const read = async () => ({
        idea: (await client.query("SELECT search_text FROM app.ideas WHERE id = $1", [idea.id])).rows[0]
          .search_text,
        variant: (await client.query("SELECT search_text FROM app.post_variants WHERE id = $1", [variant.id]))
          .rows[0].search_text,
      });
      const inserted = await read();
      await client.query("UPDATE app.ideas SET title = 'Ünder', body = 'ٱلكتاب' WHERE id = $1", [idea.id]);
      await client.query(
        `UPDATE app.post_variants SET "text" = 'ـكتاب', parts = '[{"kind": "first_comment", "text": "ٱلقلم"}]' WHERE id = $1`,
        [variant.id],
      );
      return { inserted, updated: await read() };
    });
    expect(found).toEqual({
      inserted: { idea: "احمد body 3", variant: "hello ه احمد" },
      updated: { idea: "ünder الكتاب", variant: "كتاب القلم" },
    });
  });

  it("the Persian yeh and keheh are searched as the Arabic letters", async () => {
    const found = await admin((client) => client.query("SELECT app.search_fold(U&'\\06CC\\06A9') AS folded"));
    expect(found.rows[0].folded).toBe("\u064a\u0643");
  });

  it("a variant is searched by its text and the texts of its parts together", async () => {
    const found = await admin((client) =>
      client.query(
        `SELECT app.variant_search_text('Hello', '[{"kind": "thread_reply", "text": "إِحمد"}, {"kind": "first_comment", "text": "Two"}]') AS folded`,
      ),
    );
    expect(found.rows[0].folded).toBe("hello احمد two");
  });
});
