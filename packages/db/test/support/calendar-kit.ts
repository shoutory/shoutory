import { randomUUID } from "node:crypto";
import type { Client } from "pg";
import { afterAll, afterEach, beforeAll, inject } from "vitest";
import type { TenantCtx } from "../../src/context/with-tenant.js";
import {
  cloneTemplate,
  readTestEnv,
  type TestDatabase,
  withAdminClient,
} from "../../src/testing/template.js";
import { asUser, OA, seedMembers, U, WA, WB } from "./members-seed.js";
import { openTx } from "./race.js";

// What the calendar read tests share: a migrated clone with two workspaces, the callers the readers must tell apart, and
// planted targets, operations and outbox events. The files that read a feed are split by the visibility horizon, which is
// the oldest open transaction of the whole cluster: a file that depends on it runs alone (`*.horizon.test.ts`).
export const env = readTestEnv();

const seat = (user: string, workspace: string): TenantCtx => ({
  ...asUser(user),
  organizationId: OA,
  workspaceIds: [workspace],
});
export const VIEWER = seat(U.viewer, WA);
export const OUTSIDER = seat(U.bOwner, WB);
export const PORTAL: TenantCtx = { principalKind: "portal", portalGrantId: randomUUID(), workspaceIds: [WA] };
export const READER: TenantCtx = {
  principalKind: "job",
  principalId: randomUUID(),
  jobPurpose: "calendar_events",
};
export const OTHER_JOB: TenantCtx = { principalKind: "job", principalId: randomUUID(), jobPurpose: "ledger" };

export const NIL = "00000000-0000-0000-0000-000000000000";
// The readers end every answer with one row that has no id and carries the horizon; the events are the rows with an id.
export const AFTER =
  "SELECT * FROM app.calendar_events_after($1, $2::xid8, $3::uuid, $4) WHERE id IS NOT NULL";
export const SINCE = "SELECT * FROM app.calendar_events_since($1::xid8, $2::uuid, $3) WHERE id IS NOT NULL";
export const AFTER_HORIZON =
  "SELECT horizon FROM app.calendar_events_after($1, $2::xid8, $3::uuid, $4) WHERE id IS NULL";
export const SINCE_HORIZON =
  "SELECT horizon FROM app.calendar_events_since($1::xid8, $2::uuid, $3) WHERE id IS NULL";

export interface Answer {
  rows: Record<string, unknown>[];
  error: { code?: string; message?: string } | undefined;
}
export interface Planted {
  post: string;
  variant: string;
  op: string;
}
type Rows = (sql: string, params?: unknown[]) => Promise<Record<string, unknown>[]>;
type Admin = <T>(run: (client: Client) => Promise<T>) => Promise<T>;

function executor(database: () => TestDatabase) {
  return async (ctx: TenantCtx, sql: string, params: unknown[] = []): Promise<Answer> => {
    const client = await openTx(database().pool("app"), ctx);
    try {
      const answer = (await client.query(sql, params)).rows;
      await client.query("COMMIT");
      return { rows: answer, error: undefined };
    } catch (error) {
      return { rows: [], error: error as Answer["error"] };
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  };
}

function planter(admin: Admin, rows: Rows) {
  async function plant(
    workspace: string,
    channel: string,
    over: { deleted?: boolean; due?: boolean } = {},
  ): Promise<Planted> {
    const [post] = await rows(
      `INSERT INTO app.posts (workspace_id, author_kind, author_id, status, deleted_at)
       VALUES ($1, 'user', $2, 'scheduled', CASE WHEN $3 THEN now() END) RETURNING id`,
      [workspace, U.editor, over.deleted ?? false],
    );
    const [variant] = await rows(
      `INSERT INTO app.post_variants (workspace_id, post_id, channel_id, schedule_state, due_at)
       VALUES ($1, $2, $3, $4, CASE WHEN $5 THEN now() + interval '1 day' END) RETURNING id`,
      [workspace, post?.id, channel, over.due === false ? "draft" : "scheduled", over.due !== false],
    );
    const op = await admin(async (client) => {
      await client.query("BEGIN");
      await client.query("SET LOCAL session_replication_role = replica");
      const made = await client.query(
        `INSERT INTO app.operations (workspace_id, variant_id, channel_id, provider_id, queue, kind, state, effect,
           fencing_token, last_actor, idempotency_marker, requested_by, lease_seconds, due_at, next_attempt_at, lateness_deadline)
         VALUES ($1, $2, $3, 'calendar-floor', 'publish.calendar-floor', 'publish', 'published', 'confirmed', 1, 'S', $4, $5, 60,
           now(), now(), now() + interval '2 hours') RETURNING id`,
        [workspace, variant?.id, channel, randomUUID(), U.editor],
      );
      await client.query("COMMIT");
      return made.rows[0].id as string;
    });
    return { post: post?.id as string, variant: variant?.id as string, op };
  }
  const event = async (workspace: string, type: string, planted: Planted | null): Promise<string> =>
    (
      await rows(
        `INSERT INTO app.outbox (workspace_id, type, payload) VALUES ($1, $2, $3::jsonb) RETURNING id`,
        [workspace, type, JSON.stringify(planted ? { operation_id: planted.op, state: "published" } : {})],
      )
    )[0]?.id as string;
  return { plant, event };
}

export function installCalendarKit() {
  let db: TestDatabase;
  const channels = { a: "", b: "" };
  const admin: Admin = (run) => withAdminClient(env, db.name, run);
  const rows: Rows = (sql, params = []) => admin(async (client) => (await client.query(sql, params)).rows);
  const { plant, event } = planter(admin, rows);
  beforeAll(async () => {
    db = await cloneTemplate(env, inject("shoutoryTemplate"));
    await admin((client) => seedMembers(client));
    const channel = async (workspace: string) =>
      (
        await rows(
          `INSERT INTO app.channels (workspace_id, provider_id, account_kind, provider_account_id, display_name, connection_state)
           VALUES ($1, 'calendar-floor', 'profile', $2, $2, 'connected') RETURNING id`,
          [workspace, randomUUID()],
        )
      )[0]?.id as string;
    channels.a = await channel(WA);
    channels.b = await channel(WB);
  });
  afterAll(() => db.drop());
  afterEach(async () => {
    for (const table of ["outbox", "operations", "post_variants", "posts"])
      await rows(`DELETE FROM app.${table}`);
  });
  async function plantFeed() {
    const [mine, theirs, gone] = [
      await plant(WA, channels.a),
      await plant(WB, channels.b),
      await plant(WA, channels.a, { deleted: true }),
    ];
    await event(WA, "operation.published", mine);
    await event(WB, "operation.published", theirs);
    await event(WA, "operation.published", gone);
    await event(WA, "media.uploaded", null);
    return { mine, theirs, gone };
  }
  return {
    get db() {
      return db;
    },
    get channelA() {
      return channels.a;
    },
    get channelB() {
      return channels.b;
    },
    admin,
    rows,
    exec: executor(() => db),
    plant,
    event,
    plantFeed,
  };
}
