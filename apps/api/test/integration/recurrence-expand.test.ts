import { randomUUID } from "node:crypto";
import { createAppPool } from "@shoutory/db/pool";
import { cloneTemplate, readTestEnv, type TestDatabase, withAdminClient } from "@shoutory/db/testing";
import { afterAll, afterEach, beforeAll, describe, expect, inject, it } from "vitest";
import { expandRecurrences } from "../../src/jobs/recurrence-expand.js";
import { createLogger } from "../../src/logging/logger.js";
import { seedWorkspace } from "../support/ledger-seed.js";

// What the job adds to the definers: it reads a page of rules, computes the dates in each rule's zone, keeps to the
// horizon and hands each rule's dates to the apply definer. Times are planted relative to the real clock, because the
// definer judges the margin and the due time against it.
const env = readTestEnv();
let db: TestDatabase;
let ws = "";
let author = "";
let channel = "";
const lines: string[] = [];
const logger = createLogger({ secrets: [], stream: { write: (line) => void lines.push(line) } });
const admin = <T>(run: Parameters<typeof withAdminClient<T>>[2]) => withAdminClient(env, db.name, run);
const rows = (sql: string, params: unknown[] = []) =>
  admin(async (client) => (await client.query(sql, params)).rows);
const PROVIDER = "recurrence-job";
const margins = { [PROVIDER]: 300 };
const pool = () => createAppPool(db.url("worker"), () => undefined);

beforeAll(async () => {
  db = await cloneTemplate(env, inject("shoutoryTemplate"));
  ws = await admin((client) => seedWorkspace(client));
  author = (await rows("SELECT user_id FROM app.workspace_members WHERE workspace_id = $1", [ws]))[0]
    ?.user_id as string;
  channel = await channelIn();
});
afterAll(() => db.drop());
afterEach(async () => {
  await rows(
    "DELETE FROM app.post_variants WHERE post_id IN (SELECT id FROM app.posts WHERE origin = 'recurrence')",
  );
  await rows("UPDATE app.posts SET current_version_id = NULL WHERE origin = 'recurrence'");
  await rows(
    "DELETE FROM app.post_versions WHERE post_id IN (SELECT id FROM app.posts WHERE origin = 'recurrence')",
  );
  await rows("DELETE FROM app.posts WHERE origin = 'recurrence'");
  await rows("DELETE FROM app.recurrence_rules");
});

const channelIn = async () =>
  (
    await rows(
      `INSERT INTO app.channels (workspace_id, provider_id, account_kind, provider_account_id, display_name, connection_state)
       VALUES ($1, $2, 'profile', $3, $3, 'connected') RETURNING id`,
      [ws, PROVIDER, randomUUID()],
    )
  )[0]?.id as string;

async function plantTemplate(text = "hello", onChannel = channel): Promise<string> {
  const [post] = await rows(
    "INSERT INTO app.posts (workspace_id, author_kind, author_id, status) VALUES ($1, 'user', $2, 'draft') RETURNING id",
    [ws, author],
  );
  const snapshot = {
    draft: {
      variants: [{ channel_id: onChannel, post_type: "text", text, parts: [], settings: {}, media: [] }],
    },
  };
  const [version] = await rows(
    `INSERT INTO app.post_versions (workspace_id, post_id, version_no, kind, snapshot, snapshot_hash, created_by)
     VALUES ($1, $2, 1, 'save', $3::jsonb, decode(repeat('ab', 32), 'hex'), $4) RETURNING id`,
    [ws, post?.id, JSON.stringify(snapshot), author],
  );
  await rows("UPDATE app.posts SET current_version_id = $2 WHERE id = $1", [post?.id, version?.id]);
  await rows(
    `INSERT INTO app.post_variants (workspace_id, post_id, channel_id, "text") VALUES ($1, $2, $3, $4)`,
    [ws, post?.id, onChannel, text],
  );
  return post?.id as string;
}

const MINUTE = 60_000;
const HOUR = 3_600_000;
const hhmm = (ms: number) => new Date(ms).toISOString().slice(11, 16);
const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);
// The minute that starts `offset` from now, so the rule's first occurrence is that far ahead.
const at = (offset: number) => Math.ceil((Date.now() + offset) / MINUTE) * MINUTE;

interface Rule {
  text?: string;
  firstAt?: number;
  startsDaysAgo?: number;
  template?: string;
}
async function plantRule(o: Rule = {}): Promise<string> {
  const first = o.firstAt ?? at(HOUR);
  return (
    await rows(
      `INSERT INTO app.recurrence_rules (workspace_id, template_post_id, name, rule, local_time, tz, starts_on, created_by)
       VALUES ($1, $2, 'Daily', $3, $4, 'UTC', $5::date - $6::int, $7) RETURNING id`,
      [
        ws,
        o.template ?? (await plantTemplate()),
        o.text ?? "FREQ=DAILY",
        hhmm(first),
        day(first),
        o.startsDaysAgo ?? 0,
        author,
      ],
    )
  )[0]?.id as string;
}

const run = async (over: { workers?: number } = {}) => {
  const workers = pool();
  try {
    const results = await Promise.all(
      Array.from({ length: over.workers ?? 1 }, () =>
        expandRecurrences({ pool: workers, logger, margins, now: () => new Date() }),
      ),
    );
    return results[0];
  } finally {
    await workers.end();
  }
};
const made = (rule: string) =>
  rows(
    `SELECT to_char(p.occurrence_local, 'YYYY-MM-DD"T"HH24:MI') AS local, p.origin, p.status, v.schedule_state,
       v.due_at, v.text
     FROM app.posts p JOIN app.post_variants v ON v.post_id = p.id WHERE p.recurrence_rule_id = $1
     ORDER BY p.occurrence_local`,
    [rule],
  );
const ruleRow = async (rule: string) =>
  (
    await rows(
      `SELECT active, pause_reason, version, to_char(last_expanded_local, 'YYYY-MM-DD"T"HH24:MI') AS cursor
       FROM app.recurrence_rules WHERE id = $1`,
      [rule],
    )
  )[0];

describe("the expansion job creates what the rule says in its horizon", () => {
  it("a daily rule gets its next 14 days as scheduled posts of origin recurrence, once", async () => {
    const first = at(HOUR);
    const rule = await plantRule({ firstAt: first });
    await run();
    const created = await made(rule);
    expect(created).toHaveLength(14);
    expect(created[0]).toMatchObject({
      local: `${day(first)}T${hhmm(first)}`,
      origin: "recurrence",
      status: "scheduled",
      schedule_state: "scheduled",
      text: "hello",
    });
    expect(new Date(String(created[0]?.due_at)).getTime()).toBe(first);
    // Written when the job's transaction commits, so the job must be able to read its own posts then.
    expect(
      await rows(
        `SELECT 1 FROM app.outbox o JOIN app.posts p ON p.id::text = o.payload ->> 'post_id'
         WHERE o.type = 'post.scheduled' AND p.recurrence_rule_id = $1`,
        [rule],
      ),
    ).toHaveLength(14);
    await run();
    expect(await made(rule)).toHaveLength(14);
  });

  it("a monthly rule still gets two occurrences ahead beyond 14 days, and a second run adds none", async () => {
    const rule = await plantRule({ text: "FREQ=MONTHLY;BYMONTHDAY=1" });
    await rows("UPDATE app.recurrence_rules SET starts_on = current_date WHERE id = $1", [rule]);
    await run();
    expect(await made(rule)).toHaveLength(2);
    await run();
    expect(await made(rule)).toHaveLength(2);
  });
});

describe("what the expansion job reads, and when", () => {
  it("a rule not due is not read, and a run writes when it next has something to do", async () => {
    const rule = await plantRule();
    const dueIn = async () =>
      (
        await rows(
          "SELECT extract(epoch FROM next_due - now())::float8 AS s FROM app.recurrence_rules WHERE id = $1",
          [rule],
        )
      )[0]?.s as number;
    await rows("UPDATE app.recurrence_rules SET next_due = now() + interval '1 day' WHERE id = $1", [rule]);
    await run();
    expect(await made(rule)).toEqual([]);
    await rows("UPDATE app.recurrence_rules SET next_due = NULL WHERE id = $1", [rule]);
    await run();
    expect(await made(rule)).toHaveLength(14);
    expect(await dueIn()).toBeGreaterThan(0);
    expect(await dueIn()).toBeLessThanOrEqual(2 * 86_400);
  });

  it("an edited template is read live, so the next occurrences carry its new text", async () => {
    const template = await plantTemplate("first text");
    const rule = await plantRule({ template });
    await rows(
      `UPDATE app.post_versions SET snapshot = jsonb_set(snapshot, '{draft,variants,0,text}', '"second text"')
       WHERE post_id = $1`,
      [template],
    );
    await run();
    expect((await made(rule))[0]?.text).toBe("second text");
  });
});

describe("an occurrence that is already past or too close is never created late", () => {
  const ROWS: [string, () => Rule][] = [
    ["a rule that started 30 days ago", () => ({ firstAt: at(HOUR), startsDaysAgo: 30 })],
    ["a rule whose first time was five minutes ago", () => ({ firstAt: at(-5 * MINUTE) })],
    ["a rule whose first time is inside the dispatch margin", () => ({ firstAt: at(2 * MINUTE) })],
  ];
  it.each(ROWS)("%s leaves no row before the margin and the cursor passes it", async (_what, build) => {
    const rule = await plantRule(build());
    await run();
    const created = await made(rule);
    const earliest = Date.now() + 300_000;
    expect(created.length).toBeGreaterThan(0);
    for (const row of created) expect(new Date(String(row.due_at)).getTime()).toBeGreaterThan(earliest);
    const before = created.length;
    await run();
    expect(await made(rule)).toHaveLength(before);
    expect((await ruleRow(rule))?.cursor).not.toBeNull();
  });
});

describe("workers that expand one rule together create each occurrence once", () => {
  it.each([2, 20])("%s sessions at once", async (workers) => {
    const rule = await plantRule();
    await run({ workers });
    const created = await made(rule);
    expect(created).toHaveLength(14);
    expect(new Set(created.map((row) => row.local)).size).toBe(14);
  });
});

// The template becomes a picture post holding these files.
const picturePost = (template: string, media: string[]) =>
  admin(async (client) => {
    await client.query("BEGIN");
    await client.query("SET LOCAL session_replication_role = replica");
    await client.query(
      `UPDATE app.post_versions SET snapshot = jsonb_set(jsonb_set(snapshot, '{draft,variants,0,post_type}', '"image"'),
         '{draft,variants,0,media}', $2::jsonb) WHERE post_id = $1`,
      [template, JSON.stringify(media.map((media_id) => ({ media_id })))],
    );
    await client.query("COMMIT");
  });
async function asset(workspace: string, state: "ready" | "deleted"): Promise<string> {
  const [made] = await rows(
    `INSERT INTO app.media_assets (workspace_id, object_key, file_name, mime, byte_size, sha256, state, source,
       created_by, deleted_at)
     VALUES ($1::uuid, 'ws/' || $1::text || '/' || gen_random_uuid(), 'a.png', 'image/png', 10,
       sha256(gen_random_uuid()::text::bytea), $2::text, 'upload', $3, CASE WHEN $2::text = 'deleted' THEN now() END)
     RETURNING id`,
    [workspace, state, author],
  );
  return made?.id as string;
}
async function anotherWorkspace(): Promise<string> {
  const slug = `other-${randomUUID().slice(0, 8)}`;
  const [made] = await rows(
    `WITH o AS (INSERT INTO app.organizations (name, slug, type) VALUES ($1, $1, 'team') RETURNING id)
     INSERT INTO app.workspaces (organization_id, name, slug) SELECT o.id, $1, $1 FROM o RETURNING id`,
    [slug],
  );
  return made?.id as string;
}

type Change = (template: string, own: string) => Promise<unknown>;
const CANNOT_EXPAND: [string, string, Change][] = [
  [
    "the template is no longer a draft",
    "template_unavailable",
    (template) => rows("UPDATE app.posts SET status = 'in_review' WHERE id = $1", [template]),
  ],
  [
    "a template channel is not connected",
    "channel_disconnected",
    (_template, own) =>
      rows("UPDATE app.channels SET connection_state = 'needs_reconnect' WHERE id = $1", [own]),
  ],
  [
    "its draft became a picture post with no picture",
    "template_unavailable",
    (template) => picturePost(template, []),
  ],
  [
    "the picture of its picture post was deleted",
    "template_unavailable",
    async (template) => picturePost(template, [await asset(ws, "deleted")]),
  ],
  [
    "the picture of its picture post belongs to another workspace",
    "template_unavailable",
    async (template) => picturePost(template, [await asset(await anotherWorkspace(), "ready")]),
  ],
];

describe("a rule that cannot expand pauses itself and the next rule still does", () => {
  async function broken(change: Change): Promise<string> {
    const own = await channelIn();
    const template = await plantTemplate("hello", own);
    await change(template, own);
    return plantRule({ template });
  }
  it.each(CANNOT_EXPAND)("%s", async (_what, reason, change) => {
    const stopped = await broken(change);
    const healthy = await plantRule();
    await run();
    expect(await ruleRow(stopped)).toMatchObject({ active: false, pause_reason: reason });
    expect(await made(stopped)).toEqual([]);
    expect(await made(healthy)).toHaveLength(14);
  });

  it("a stored rule text the parser refuses pauses with rule_invalid", async () => {
    const stopped = await plantRule({ text: "FREQ=HOURLY" });
    const healthy = await plantRule();
    await run();
    expect(await ruleRow(stopped)).toMatchObject({ active: false, pause_reason: "rule_invalid" });
    expect(await made(healthy)).toHaveLength(14);
  });

  it("a creator who lost the edit permission pauses the rule with author_unavailable", async () => {
    const rule = await plantRule();
    await rows("UPDATE app.recurrence_rules SET created_by = $2 WHERE id = $1", [rule, randomUUID()]);
    await run();
    expect(await ruleRow(rule)).toMatchObject({ active: false, pause_reason: "author_unavailable" });
  });
});

describe("a rule the job reads is not one that was paused or finished", () => {
  it("a paused rule is not read, and resume expands from now without the missed occurrences", async () => {
    const rule = await plantRule({ startsDaysAgo: 3 });
    await rows("UPDATE app.recurrence_rules SET active = false, pause_reason = 'user' WHERE id = $1", [rule]);
    await run();
    expect(await made(rule)).toEqual([]);
    await rows("UPDATE app.recurrence_rules SET active = true, pause_reason = NULL WHERE id = $1", [rule]);
    await run();
    const created = await made(rule);
    expect(created.length).toBeGreaterThan(0);
    for (const row of created) expect(new Date(String(row.due_at)).getTime()).toBeGreaterThan(Date.now());
  });

  it("a rule that has produced its last occurrence is left alone", async () => {
    const rule = await plantRule({ text: "FREQ=DAILY;COUNT=2" });
    await run();
    expect(await made(rule)).toHaveLength(2);
    const stored = await ruleRow(rule);
    await run();
    expect(await ruleRow(rule)).toEqual(stored);
  });

  it("101 rules are all read, a page of 100 and one more", async () => {
    const template = await plantTemplate();
    await rows(
      `INSERT INTO app.recurrence_rules (workspace_id, template_post_id, name, rule, local_time, tz, starts_on, created_by)
       SELECT $1, $2, 'bulk ' || n, 'FREQ=DAILY;COUNT=1', $3, 'UTC', $4::date + n::int, $5 FROM generate_series(1, 101) AS n`,
      [ws, template, hhmm(at(HOUR)), day(at(HOUR)), author],
    );
    expect(await run()).toMatchObject({ rules: 101, created: 101 });
    expect((await rows("SELECT count(*)::int AS n FROM app.posts WHERE origin = 'recurrence'"))[0]?.n).toBe(
      101,
    );
  });
});
