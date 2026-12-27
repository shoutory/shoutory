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
import { lookSql } from "../support/notice-look.js";
import { forgetStatistics, plansOf, rowsRead } from "../support/plan-reads.js";

const env = readTestEnv();
const PILE = 5000;
const LIMIT = 10;
// What a look may take of a table for each arm: a small multiple of its batch, whatever waits behind it.
const BOUND = 20 * LIMIT;
const STATISTICS = ["without statistics", "with fresh statistics"];
const TABLES = [
  "app.posts",
  "app.post_variants",
  "app.post_versions",
  "app.notifications",
  "app.approval_requests",
  "app.workspace_members",
  "app.digest_runs",
  "app.notification_preferences",
  "app.channels",
  "app.operations",
  "app.channel_credentials",
  "app.rss_feeds",
];

// A database of its own for each pile, planted with no statistics.
function pile(plantIt: (client: Client) => Promise<void>) {
  let db: TestDatabase;
  const admin = <T>(run: (client: Client) => Promise<T>) => withAdminClient(env, db.name, run);
  beforeAll(async () => {
    db = await cloneTemplate(env, inject("shoutoryTemplate"));
    await admin(async (client) => {
      await seedMembers(client);
      await forgetStatistics(client, TABLES);
      await client.query("SET session_replication_role = replica");
      await plantIt(client);
    });
  }, 120_000);
  afterAll(() => db.drop());
  const analyze = (statistics: string) =>
    admin(async (client) => {
      if (statistics === "with fresh statistics")
        for (const table of TABLES) await client.query(`ANALYZE ${table}`);
    });
  return { admin, analyze };
}

// A transaction of the ledger job, left open.
async function asLedger(client: Client) {
  await client.query("SET session_replication_role = origin");
  await client.query("BEGIN");
  await client.query(
    `SELECT set_config('app.principal_kind', 'job', true), set_config('app.principal_id', $1, true),
       set_config('app.job_purpose', 'ledger', true)`,
    [randomUUID()],
  );
}

// One call as the ledger job, rolled back unless it is to be kept.
async function look(client: Client, sql: string, end = "ROLLBACK") {
  let answered: Record<string, unknown>[] = [];
  await asLedger(client);
  const plans = await plansOf(client, async () => {
    await client.query("SET LOCAL ROLE shoutory_worker");
    answered = (await client.query(sql)).rows;
    await client.query("RESET ROLE");
  });
  await client.query(end);
  return { answered, read: rowsRead(plans) };
}
const NOTICES = lookSql(LIMIT, "n.kind, n.subject_id");
const subjects = (answered: Record<string, unknown>[], kind: string) =>
  answered.filter((row) => row.kind === kind).map((row) => row.subject_id as string);
const within = (read: Record<string, number>, tables: string[]) => {
  const most = Math.max(...tables.map((table) => read[table] ?? 0));
  expect(most, JSON.stringify(read)).toBeLessThanOrEqual(BOUND);
};

// `count` published posts, the first the longest ago, `ago` and one second apart; answers them in that order.
async function published(client: Client, author: string, count: number, ago: string): Promise<string[]> {
  const made = await client.query(
    `WITH g AS (SELECT uuidv7() AS post, n, now() - $4::interval + n * interval '1 millisecond' AS at
         FROM generate_series(1, $3::int) AS n),
       p AS (INSERT INTO app.posts (id, workspace_id, author_kind, author_id, status)
         SELECT post, $1, 'user', $2, 'published' FROM g),
       v AS (INSERT INTO app.post_variants (workspace_id, post_id, channel_id, schedule_state, due_at, published_at)
         SELECT $1, post, gen_random_uuid(), 'settled', at, at FROM g)
     SELECT post FROM g ORDER BY n`,
    [WA, author, count, ago],
  );
  return made.rows.map((row) => row.post as string);
}

describe("published posts that nobody can be told of", () => {
  let reachable: string;
  const at = pile(async (client) => {
    await published(client, randomUUID(), PILE, "3 hours");
    [reachable] = (await published(client, U.editor, 1, "1 minute")) as [string];
  });

  describe.each(STATISTICS)("%s", (statistics) => {
    beforeAll(async () => {
      await at.admin(unlooked);
      await at.analyze(statistics);
    });

    it("are each read by one look and not again, and hold nobody back", async () => {
      const first = await at.admin((client) => look(client, NOTICES, "COMMIT"));
      expect(first.answered).toEqual([]);
      within(first.read, ["posts", "post_variants"]);
      expect(await at.admin(untilNamed)).toEqual([reachable]);
      const after = await at.admin((client) => look(client, NOTICES));
      expect(after.answered).toEqual([]);
      within(after.read, ["posts", "post_variants"]);
    });
  });
});

// As if no look had been taken yet.
const unlooked = async (client: Client) => {
  await client.query("SET session_replication_role = replica");
  await client.query("UPDATE app.post_variants SET notice_next_at = NULL");
};

// Whole batches, each kept, until one names a post.
async function untilNamed(client: Client): Promise<string[]> {
  for (let looks = 0; looks <= PILE / 500; looks += 1) {
    const { answered } = await look(client, lookSql(500, "n.kind, n.subject_id"), "COMMIT");
    const named = subjects(answered, "post_published");
    if (named.length > 0) return named;
  }
  return [];
}

describe("a large pile of published posts still to be told", () => {
  let posts: string[];
  const at = pile(async (client) => {
    posts = await published(client, U.editor, PILE, "3 hours");
  });

  describe.each(STATISTICS)("%s", (statistics) => {
    beforeAll(() => at.analyze(statistics));

    it("gives a look the oldest batch of them, and reads no more of the pile", async () => {
      const { answered, read } = await at.admin((client) => look(client, NOTICES));
      expect(subjects(answered, "post_published")).toEqual(posts.slice(0, LIMIT));
      within(read, ["posts", "post_variants"]);
    });
  });

  it("names the last of the pile once all before them are told", async () => {
    await at.admin((client) =>
      client.query(
        `INSERT INTO app.notifications (workspace_id, user_id, kind, subject_id, level)
         SELECT v.workspace_id, $1, 'post_published', v.post_id, 'd' || extract(epoch FROM v.due_at)::bigint
         FROM app.post_variants AS v WHERE v.post_id = ANY ($2::uuid[])`,
        [U.editor, posts.slice(0, -3)],
      ),
    );
    await at.admin(unlooked);
    expect(await at.admin(untilNamed)).toEqual(posts.slice(-3));
  });
});

describe("two looks at the published posts at once", () => {
  let posts: string[];
  const at = pile(async (client) => {
    posts = await published(client, U.editor, 4, "3 hours");
  });

  it("share the targets between them and name each post once", async () => {
    const two = "SELECT subject_id FROM app.notice_candidates('post_published', 2)";
    const open = async (client: Client) => {
      await asLedger(client);
      await client.query("SET LOCAL ROLE shoutory_worker");
      return (await client.query(two)).rows.map((row) => row.subject_id as string);
    };
    const taken = await at.admin((first) =>
      at.admin(async (second) => {
        const both = [await open(first), await open(second)];
        await first.query("COMMIT");
        await second.query("COMMIT");
        return both;
      }),
    );
    expect(taken).toEqual([posts.slice(0, 2), posts.slice(2)]);
    expect((await at.admin((client) => look(client, two))).answered).toEqual([]);
  });
});

// Scheduled targets due a minute ago whose medium does not exist, so each one is held; the earliest due first.
const HELD = `WITH g AS (SELECT uuidv7() AS post, uuidv7() AS version, uuidv7() AS variant, n,
    now() - interval '1 minute' + n * interval '1 millisecond' AS due FROM generate_series(1, $4::int) AS n),
  p AS (INSERT INTO app.posts (id, workspace_id, author_kind, author_id, status)
    SELECT post, $1, 'user', $2, 'scheduled' FROM g),
  w AS (INSERT INTO app.post_versions (id, workspace_id, post_id, version_no, kind, snapshot, snapshot_hash, created_by)
    SELECT version, $1, post, 1, 'scheduled', jsonb_build_object('version', 1, 'resolved',
        jsonb_build_object('media', jsonb_build_object(gen_random_uuid()::text, 'ab'), 'variants', '[]'::jsonb)),
      decode(repeat('ab', 32), 'hex'), $2 FROM g),
  v AS (INSERT INTO app.post_variants (id, workspace_id, post_id, channel_id, schedule_state, frozen_version_id, due_at)
    SELECT variant, $1, post, $3, 'scheduled', version, due FROM g)
  SELECT variant FROM g ORDER BY n`;

describe("a large pile of held targets", () => {
  let held: string[];
  const at = pile(async (client) => {
    const channel = await client.query(
      `INSERT INTO app.channels (workspace_id, provider_id, account_kind, provider_account_id, display_name,
         connection_state) VALUES ($1, 'pile-net', 'profile', 'pile', 'Pile', 'connected') RETURNING id`,
      [WA],
    );
    const made = await client.query(HELD, [WA, U.editor, channel.rows[0].id, PILE]);
    held = made.rows.map((row) => row.variant as string);
  });

  describe.each(STATISTICS)("%s", (statistics) => {
    beforeAll(() => at.analyze(statistics));

    it("gives a look the batch due first, and reads no more of the pile", async () => {
      const { answered, read } = await at.admin((client) => look(client, NOTICES));
      expect(subjects(answered, "held_media")).toEqual(held.slice(0, LIMIT));
      within(read, ["post_variants", "post_versions"]);
    }, 30_000);
  });
});

// Cancelled sends, settled `$5` ago, of drafts on a channel in the state `$4`, whose deadline passed two days ago.
const CANCELLED = `WITH c AS (INSERT INTO app.channels (workspace_id, provider_id, account_kind, provider_account_id,
      display_name, connection_state, reconnect_deadline)
    VALUES ($1, 'pile-net', 'profile', gen_random_uuid()::text, 'Pile', $4, now() - interval '2 days') RETURNING id),
  g AS (SELECT uuidv7() AS post, uuidv7() AS variant, n FROM generate_series(1, $3::int) AS n),
  p AS (INSERT INTO app.posts (id, workspace_id, author_kind, author_id, status)
    SELECT post, $1, 'user', $2, 'draft' FROM g),
  v AS (INSERT INTO app.post_variants (id, workspace_id, post_id, channel_id, schedule_state)
    SELECT variant, $1, post, c.id, 'draft' FROM g, c)
  INSERT INTO app.operations (workspace_id, channel_id, variant_id, kind, state, last_actor, settled_at, provider_id,
      queue, due_at, lateness_deadline, idempotency_marker, requested_by)
    SELECT $1, c.id, variant, 'publish', 'cancelled', 'S', now() - $5::interval + n * interval '1 millisecond',
      'pile-net', 'publish.pile-net', now() - $5::interval, now() - $5::interval, gen_random_uuid()::text, $2
    FROM g, c`;

describe("many cancelled sends and one draft of a channel that lost its connection", () => {
  let lost: string;
  const at = pile(async (client) => {
    await client.query(CANCELLED, [WA, U.editor, PILE, "connected", "1 day"]);
    await client.query(CANCELLED, [WA, U.editor, PILE, "needs_reconnect", "40 days"]);
    await client.query(CANCELLED, [WA, U.editor, 1, "needs_reconnect", "1 day"]);
    const post = await client.query("SELECT post_id FROM app.post_variants ORDER BY id DESC LIMIT 1");
    lost = post.rows[0].post_id as string;
  });

  describe.each(STATISTICS)("%s", (statistics) => {
    beforeAll(() => at.analyze(statistics));

    it("reads the lost channel's sends of the week, and no other", async () => {
      const sql = `SELECT subject_id FROM app.notice_candidates('drafts_day_30', ${LIMIT})`;
      const { answered, read } = await at.admin((client) => look(client, sql));
      expect(answered.map((row) => row.subject_id)).toEqual([lost]);
      within(read, ["operations", "post_variants", "posts"]);
    });
  });
});

// `count` rows of each thing a notice can speak of, none of them due: connected channels whose tokens last, channels
// whose deadline passed, healthy feeds, and operations published or not yet to be escalated.
const QUIET = [
  `INSERT INTO app.channels (workspace_id, provider_id, account_kind, provider_account_id, display_name,
     connection_state, health) SELECT $1, 'p', 'profile', n::text, 'P', 'connected', 'ok'
   FROM generate_series(1, $2::int) AS n`,
  `INSERT INTO app.channel_credentials (workspace_id, channel_id, generation, kind, format_version, key_id, iv,
     ciphertext, auth_tag, wrap_iv, wrap_tag, wrapped_dek, access_expires_at)
   SELECT workspace_id, id, 1, 'channel_token', 1, 'k', '\\x00', '\\x00', '\\x00', '\\x00', '\\x00', '\\x00',
     now() + interval '60 days' FROM app.channels WHERE workspace_id = $1 LIMIT $2`,
  `INSERT INTO app.operations (workspace_id, channel_id, variant_id, kind, state, last_actor, provider_id, queue,
     due_at, lateness_deadline, idempotency_marker, requested_by, next_escalation_at, settled_at)
   SELECT c.workspace_id, c.id, gen_random_uuid(), 'publish', s.state, 'S', 'p', 'publish.p', now(), now(),
     gen_random_uuid()::text, c.id, s.at, s.settled
   FROM (SELECT * FROM app.channels WHERE workspace_id = $1 LIMIT $2) AS c,
     (VALUES ('published', NULL::timestamptz, now()), ('needs_human', now() + interval '1 day', NULL),
       ('unverified', now() + interval '1 day', NULL)) AS s (state, at, settled)`,
  `INSERT INTO app.channels (workspace_id, provider_id, account_kind, provider_account_id, display_name,
     connection_state, reconnect_deadline) SELECT $1, 'p', 'profile', 'gone' || n, 'P', 'disconnected',
     now() - interval '90 days' FROM generate_series(1, $2::int) AS n`,
  `INSERT INTO app.rss_feeds (workspace_id, url, created_by)
   SELECT $1, 'https://a.test/' || n, $1 FROM generate_series(1, $2::int) AS n`,
];

describe("many rows that no notice speaks of", () => {
  const at = pile(async (client) => {
    for (const planted of QUIET) await client.query(planted, [WA, PILE]);
  });

  describe.each(STATISTICS)("%s", (statistics) => {
    beforeAll(() => at.analyze(statistics));

    it.each([
      "token_expiry",
      "reconnect_deadline",
      "channel_at_risk",
      "needs_human",
      "unverified",
      "feed_failing",
    ])("are not read by a look for %s", async (kind) => {
      const sql = `SELECT subject_id FROM app.notice_candidates('${kind}', ${LIMIT})`;
      const { answered, read } = await at.admin((client) => look(client, sql));
      expect(answered).toEqual([]);
      within(read, ["channels", "channel_credentials", "operations", "rss_feeds"]);
    });
  });
});

// Open requests with one target each, due in `dueIn`, asked for ten days ago; the approver is still to decide.
const REQUESTS = `WITH g AS (SELECT uuidv7() AS post, uuidv7() AS variant, uuidv7() AS request
    FROM generate_series(1, $4::int)),
  p AS (INSERT INTO app.posts (id, workspace_id, author_kind, author_id, status)
    SELECT post, $1, 'user', $2, 'scheduled' FROM g),
  v AS (INSERT INTO app.post_variants (id, workspace_id, post_id, channel_id, schedule_state, due_at)
    SELECT variant, $1, post, gen_random_uuid(), 'needs_approval', now() + $5::interval FROM g),
  r AS (INSERT INTO app.approval_requests (id, workspace_id, post_id, version_id, kind, policy_id, policy_version,
      step_plan, variant_fingerprints, requested_by, created_at)
    SELECT request, $1, post, gen_random_uuid(), 'publish', gen_random_uuid(), 1,
      jsonb_build_array(jsonb_build_object('step_no', 1, 'kind', 'members', 'approvers', jsonb_build_array($3::text),
        'min_approvals', 1)), jsonb_build_object(variant::text, 'fp'), $2, now() - interval '10 days' FROM g)
  SELECT request FROM g`;

describe("many open approval requests that are not due for a reminder", () => {
  let due: string[];
  const at = pile(async (client) => {
    await client.query(REQUESTS, [WA, U.editor, U.approver, PILE, "30 days"]);
    const made = await client.query(REQUESTS, [WA, U.editor, U.approver, 2, "1 hour"]);
    due = made.rows.map((row) => row.request as string).sort();
  });

  describe.each(STATISTICS)("%s", (statistics) => {
    beforeAll(() => at.analyze(statistics));

    it("are not read by a look that names the due ones", async () => {
      const { answered, read } = await at.admin((client) => look(client, NOTICES));
      expect(subjects(answered, "approval_reminder").sort()).toEqual(due);
      within(read, ["approval_requests", "posts", "post_variants"]);
    });
  });
});

// Active editors of the workspace, with their accounts.
async function editors(client: Client, count: number, digest = true): Promise<string[]> {
  const made = await client.query(
    `WITH g AS (SELECT gen_random_uuid() AS who FROM generate_series(1, $2::int)),
       u AS (INSERT INTO auth."user" (id, name, email, email_verified)
         SELECT who, 'pile', who::text || '@example.test', true FROM g)
     INSERT INTO app.workspace_members (workspace_id, user_id, role_id)
     SELECT $1, g.who, r.id FROM g, app.roles AS r WHERE r.workspace_id IS NULL AND r.key = 'editor'
     RETURNING id`,
    [WA, count],
  );
  const members = made.rows.map((row) => row.id as string);
  // A digest is off until someone turns it on.
  if (!digest) return members;
  await client.query(
    `INSERT INTO app.notification_preferences (workspace_id, member_id, event_type, channel, enabled)
     SELECT $1, m, 'post_failed', 'digest', true FROM unnest($2::uuid[]) AS m`,
    [WA, members],
  );
  return members;
}

describe("many members whose next digest is not due", () => {
  let due: string[];
  const at = pile(async (client) => {
    await editors(client, PILE, false);
    await client.query(`INSERT INTO app.digest_runs (workspace_id, member_id, period_start, period_end, snapshot)
      SELECT workspace_id, id, now() - interval '25 hours', now() - interval '1 hour', pg_current_snapshot()
      FROM app.workspace_members`);
    due = (await editors(client, 3)).sort();
  });

  describe.each(STATISTICS)("%s", (statistics) => {
    beforeAll(() => at.analyze(statistics));

    it("are not read by a look that names the due ones", async () => {
      const sql = `SELECT member_id FROM app.digest_due(now(), ${LIMIT})`;
      const { answered, read } = await at.admin((client) => look(client, sql));
      expect(answered.map((row) => row.member_id as string).sort()).toEqual(due);
      within(read, ["workspace_members", "digest_runs"]);
    });
  });
});

describe("a kind whose digest is on unless someone turns it off", () => {
  let untouched: string[];
  let off: string;
  const at = pile(async (client) => {
    untouched = await editors(client, 3, false);
    [off] = (await editors(client, 1, false)) as [string];
    await client.query(
      `INSERT INTO app.notification_preferences (workspace_id, member_id, event_type, channel, enabled)
       VALUES ($1, $2, 'post_failed', 'digest', false)`,
      [WA, off],
    );
    await client.query(
      "UPDATE app.notification_kind_groups SET default_digest = true WHERE event_group = 'post_failed'",
    );
  });

  it("is due to members who never chose, and not to one who turned it off", async () => {
    const sql = "SELECT member_id FROM app.digest_due(now(), 500)";
    const { answered } = await at.admin((client) => look(client, sql));
    const due = answered.map((row) => row.member_id as string);
    expect(due).toEqual(expect.arrayContaining(untouched));
    expect(due).not.toContain(off);
  });
});
