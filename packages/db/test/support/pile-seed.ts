import type { Client } from "pg";

export interface Sent {
  post: string;
  variant: string;
  operation: string;
}

// One statement plants `count` posts of the workspace, each with one target that was sent 40 days ago, its operation
// and that operation's attempt. No rule of the tables is under test, so triggers and keys are left out.
const SENT = `WITH g AS (
    SELECT uuidv7() AS post, uuidv7() AS variant, uuidv7() AS operation, now() - interval '40 days' AS at
    FROM generate_series(1, $2::int)),
  p AS (INSERT INTO app.posts (id, workspace_id, author_kind, author_id, status)
    SELECT post, $1, 'user', gen_random_uuid(), 'published' FROM g),
  v AS (INSERT INTO app.post_variants (id, workspace_id, post_id, channel_id, schedule_state, due_at, published_at)
    SELECT variant, $1, post, gen_random_uuid(), 'settled', at, at FROM g),
  o AS (INSERT INTO app.operations (id, workspace_id, variant_id, channel_id, provider_id, queue, kind, state, effect,
      fencing_token, last_actor, due_at, lateness_deadline, idempotency_marker, requested_by, settled_at)
    SELECT operation, $1, variant, gen_random_uuid(), 'pile', 'publish.pile', 'publish', 'published', 'confirmed', 1,
      'S', at, at, 'pile-' || operation::text, gen_random_uuid(), at FROM g),
  a AS (INSERT INTO app.operation_attempts (workspace_id, operation_id, attempt_no, step, fencing_token, effect,
      started_at)
    SELECT $1, operation, 1, 'commit', 1, 'confirmed', at FROM g)
  SELECT post, variant, operation FROM g`;

/** A pile of sent targets in one workspace; answers each, so that a row can name a few of them. */
export async function plantSent(client: Client, workspace: string, count: number): Promise<Sent[]> {
  await client.query("SET session_replication_role = replica");
  const made = await client.query<Sent>(SENT, [workspace, count]);
  await client.query("SET session_replication_role = origin");
  return made.rows;
}
