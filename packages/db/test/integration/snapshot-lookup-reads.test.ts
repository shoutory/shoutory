import type { Client } from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import {
  cloneTemplate,
  readTestEnv,
  type TestDatabase,
  withAdminClient,
} from "../../src/testing/template.js";
import { seedMembers, U, WA } from "../support/members-seed.js";
import { forgetStatistics, plansOf, rowsRead } from "../support/plan-reads.js";

// A file named inside a stored document is looked up by a key that has to be read out of the document first.
const env = readTestEnv();
const PILE = 5000;
const TABLES = ["app.media_assets", "app.media_derivatives", "app.posts", "app.post_versions"];

let db: TestDatabase;
let media: string;
let post: string;
let version: string;
let snapshot: string;
let pool: string;
const admin = <T>(run: (client: Client) => Promise<T>) => withAdminClient(env, db.name, run);

const ASSETS = `INSERT INTO app.media_assets (id, workspace_id, object_key, file_name, mime, source, created_by, state,
    sha256)
  SELECT g.id, $1::uuid, 'ws/' || $1::text || '/' || g.id::text || '/1/original', 'a.png', 'image/png', 'upload', $2, 'ready', sha256(uuid_send(g.id))
  FROM (SELECT uuidv7() AS id FROM generate_series(1, $3::int)) AS g
  RETURNING id`;

// A pool of one repeated post, on a connected channel of its queue, that sends the one file.
async function plantPool(client: Client): Promise<string> {
  const id = async (sql: string, values: unknown[]) => (await client.query(sql, values)).rows[0].id as string;
  const channel = await id(
    `INSERT INTO app.channels (workspace_id, provider_id, account_kind, provider_account_id, display_name,
       connection_state) VALUES ($1, 'pile-net', 'profile', 'pile', 'Pile', 'connected') RETURNING id`,
    [WA],
  );
  const queue = await id(
    "INSERT INTO app.queues (workspace_id, name, tz) VALUES ($1, 'Pile', 'UTC') RETURNING id",
    [WA],
  );
  await client.query(
    "INSERT INTO app.queue_channels (workspace_id, queue_id, channel_id) VALUES ($1, $2, $3)",
    [WA, queue, channel],
  );
  const source = await id(
    `INSERT INTO app.post_versions (workspace_id, post_id, version_no, kind, snapshot, snapshot_hash, created_by)
     VALUES ($1, $2, 2, 'scheduled', $3::jsonb, sha256('y'), $4) RETURNING id`,
    [
      WA,
      post,
      JSON.stringify({ draft: { variants: [{ channel_id: channel, media: [{ media_id: media }] }] } }),
      U.editor,
    ],
  );
  const made = await id(
    `INSERT INTO app.evergreen_pools (workspace_id, queue_id, min_gap_days, created_by)
     VALUES ($1, $2, 30, $3) RETURNING id`,
    [WA, queue, U.editor],
  );
  await client.query(
    `INSERT INTO app.evergreen_items (workspace_id, pool_id, post_id, source_version_id, last_used_at)
     VALUES ($1, $2, $3, $4, now())`,
    [WA, made, post, source],
  );
  return made;
}

beforeAll(async () => {
  db = await cloneTemplate(env, inject("shoutoryTemplate"));
  await admin(async (client) => {
    await seedMembers(client);
    await forgetStatistics(client, TABLES);
    await client.query("SET session_replication_role = replica");
    media = (await client.query(ASSETS, [WA, U.editor, PILE])).rows[0].id;
    post = (
      await client.query(
        "INSERT INTO app.posts (workspace_id, author_kind, author_id, status) VALUES ($1, 'user', $2, 'draft') RETURNING id",
        [WA, U.editor],
      )
    ).rows[0].id;
    snapshot = JSON.stringify({
      draft: { variants: [{ post_type: "image", media: [{ media_id: media }] }] },
      resolved: { media: { [media]: "ab" }, variants: [{ fit: { [media]: "fit-small" } }] },
    });
    version = (
      await client.query(
        `INSERT INTO app.post_versions (workspace_id, post_id, version_no, kind, snapshot, snapshot_hash, created_by)
         VALUES ($1, $2, 1, 'scheduled', $3::jsonb, sha256('x'), $4) RETURNING id`,
        [WA, post, snapshot, U.editor],
      )
    ).rows[0].id;
    await client.query("UPDATE app.posts SET current_version_id = $2 WHERE id = $1", [post, version]);
    await client.query(
      `INSERT INTO app.post_variants (workspace_id, post_id, channel_id, schedule_state)
       VALUES ($1, $2, gen_random_uuid(), 'draft')`,
      [WA, post],
    );
    pool = await plantPool(client);
    await client.query("SET session_replication_role = origin");
  });
}, 60_000);
afterAll(() => db.drop());

interface Lookup {
  /** The purpose a helper runs under; a function that sets its own needs none. */
  purpose?: string;
  sql: string;
  values: () => unknown[];
  answer: unknown;
}
const LOOKUPS: [string, Lookup][] = [
  [
    "whether a version waits for a file",
    {
      purpose: "notice_candidates",
      sql: "SELECT app.media_held($1, $2) AS answer",
      values: () => [WA, version],
      answer: false,
    },
  ],
  [
    "the copies a version asks for",
    { sql: "SELECT app.media_fits_queue($1, $2::jsonb) AS answer", values: () => [WA, snapshot], answer: "" },
  ],
  [
    "whether a post can be repeated",
    {
      purpose: "recurrence_save",
      sql: "SELECT app.recurrence_template_problem($1, $2) AS answer",
      values: () => [WA, post],
      answer: null,
    },
  ],
  [
    "what holds back a pool's posts",
    {
      purpose: "evergreen_pools_page",
      sql: "SELECT items -> 0 -> 'blocked' AS answer FROM app.evergreen_pool_facts($1, $2, 10, 60)",
      values: () => [WA, pool],
      answer: null,
    },
  ],
];

async function run(client: Client, lookup: Lookup) {
  let answer: unknown;
  await client.query("BEGIN");
  const plans = await plansOf(client, async () => {
    if (lookup.purpose !== undefined) {
      await client.query("SELECT set_config('app.job_purpose', $1, true)", [lookup.purpose]);
      await client.query("SET LOCAL ROLE shoutory_definer");
    }
    answer = (await client.query(lookup.sql, lookup.values())).rows[0].answer;
    await client.query("RESET ROLE");
  });
  await client.query("ROLLBACK");
  return { answer, read: rowsRead(plans) };
}

describe.each(["without statistics", "with fresh statistics"])(
  "a lookup of one file in a workspace of many, %s",
  (statistics) => {
    beforeAll(async () => {
      if (statistics === "with fresh statistics")
        await admin(async (client) => {
          for (const table of TABLES) await client.query(`ANALYZE ${table}`);
        });
    });

    it.each(LOOKUPS)("%s takes few files", async (_name, lookup) => {
      const { answer, read } = await admin((client) => run(client, lookup));
      expect(answer).toEqual(lookup.answer);
      expect(read.media_assets ?? 0, JSON.stringify(read)).toBeLessThanOrEqual(10);
    });
  },
);
