import { randomUUID } from "node:crypto";
import type { Fixture } from "../integration/auth/harness.js";

// One scheduled target with a published operation, and the outbox event that says so, planted as the owner of the
// database would write them: the tests read what the app answers from them.
export interface Planted {
  readonly post: string;
  readonly variant: string;
  readonly op: string;
}

export async function plantTarget(
  fx: Fixture,
  workspace: string,
  channel: string,
  author: string,
  over: { dueInMs?: number; scheduleState?: string; opState?: string; opKind?: string; effect?: string } = {},
): Promise<Planted> {
  return fx.admin(async (client) => {
    const post = (
      await client.query(
        `INSERT INTO app.posts (workspace_id, author_kind, author_id, status) VALUES ($1, 'user', $2, 'scheduled') RETURNING id`,
        [workspace, author],
      )
    ).rows[0].id as string;
    const variant = (
      await client.query(
        `INSERT INTO app.post_variants (workspace_id, post_id, channel_id, schedule_state, due_at, local_due, due_tz)
         VALUES ($1, $2, $3, $5, now() + ($4 || ' milliseconds')::interval, now(), 'UTC') RETURNING id`,
        [workspace, post, channel, String(over.dueInMs ?? 86_400_000), over.scheduleState ?? "scheduled"],
      )
    ).rows[0].id as string;
    await client.query("BEGIN");
    await client.query("SET LOCAL session_replication_role = replica");
    const op = (
      await client.query(
        `INSERT INTO app.operations (workspace_id, variant_id, channel_id, provider_id, queue, kind, state, effect,
           fencing_token, last_actor, idempotency_marker, requested_by, lease_seconds, due_at, next_attempt_at, lateness_deadline)
         VALUES ($1, $2, $3, 'fixture_oauth', 'publish.fixture_oauth', $8, $6, $7, 1, 'S', $4, $5, 60,
           now(), now(), now() + interval '2 hours') RETURNING id`,
        [
          workspace,
          variant,
          channel,
          randomUUID(),
          author,
          over.opState ?? "published",
          over.effect ?? "confirmed",
          over.opKind ?? "publish",
        ],
      )
    ).rows[0].id as string;
    await client.query("COMMIT");
    return { post, variant, op };
  });
}

/** Many targets, each with a published operation, planted by set-based statements; answers the operation ids. */
export async function plantMany(
  fx: Fixture,
  workspace: string,
  channel: string,
  author: string,
  count: number,
): Promise<string[]> {
  return fx.admin(async (client) => {
    await client.query("BEGIN");
    await client.query("SET LOCAL session_replication_role = replica");
    const planted = await client.query(
      `WITH p AS (
         INSERT INTO app.posts (workspace_id, author_kind, author_id, status)
         SELECT $1, 'user', $2, 'scheduled' FROM generate_series(1, $4::int) RETURNING id),
       v AS (
         INSERT INTO app.post_variants (workspace_id, post_id, channel_id, schedule_state, due_at, local_due, due_tz)
         SELECT $1, p.id, $3, 'scheduled', now() + interval '1 day', now(), 'UTC' FROM p RETURNING id)
       INSERT INTO app.operations (workspace_id, variant_id, channel_id, provider_id, queue, kind, state, effect,
         fencing_token, last_actor, idempotency_marker, requested_by, lease_seconds, due_at, next_attempt_at, lateness_deadline)
       SELECT $1, v.id, $3, 'fixture_oauth', 'publish.fixture_oauth', 'publish', 'published', 'confirmed', 1, 'S',
         gen_random_uuid(), $2, 60, now(), now(), now() + interval '2 hours' FROM v RETURNING id`,
      [workspace, author, channel, count],
    );
    await client.query("COMMIT");
    return planted.rows.map((row) => row.id as string);
  });
}

/** One outbox statement that writes an event for each operation, so the events share a transaction. */
export const emitEvents = (fx: Fixture, workspace: string, operations: string[]): Promise<unknown> =>
  fx.admin((client) =>
    client.query(
      `INSERT INTO app.outbox (workspace_id, type, payload)
       SELECT $1, 'operation.published', jsonb_build_object('operation_id', op, 'state', 'published')
       FROM unnest($2::uuid[]) AS op`,
      [workspace, operations],
    ),
  );

/** The outbox event the ledger writes when an operation changes state. */
export const emitEvent = (fx: Fixture, workspace: string, planted: Planted): Promise<string> =>
  fx.admin(
    async (client) =>
      (
        await client.query(
          `INSERT INTO app.outbox (workspace_id, type, payload) VALUES ($1, 'operation.published', $2::jsonb) RETURNING id`,
          [workspace, JSON.stringify({ operation_id: planted.op, state: "published" })],
        )
      ).rows[0].id as string,
  );
