import { randomBytes } from "node:crypto";
import type { Client } from "pg";
import { U } from "./members-seed.js";

// Settles a target as published, with one published operation per part.
export async function publishTarget(
  client: Client,
  o: { ws: string; post: string; version: string; variant: string; channel: string; parts: number },
): Promise<void> {
  await client.query("BEGIN");
  await client.query("SET LOCAL session_replication_role = replica");
  await client.query(
    `UPDATE app.post_variants SET schedule_state = 'settled', presence = 'present', external_id = 'remote-1',
       published_at = now() - interval '5 minutes' WHERE id = $1`,
    [o.variant],
  );
  await client.query("UPDATE app.posts SET status = 'published' WHERE id = $1", [o.post]);
  for (let part = 0; part < o.parts; part++) {
    await client.query(
      `INSERT INTO app.operations (workspace_id, variant_id, channel_id, provider_id, queue, kind, state, effect,
         last_actor, due_at, next_attempt_at, lateness_deadline, idempotency_marker, frozen_version_id,
         frozen_snapshot_hash, requested_by, lease_seconds, fencing_token, part_index)
       VALUES ($1, $2, $3, 'approval-floor', 'publish.approval-floor', 'publish', 'published', 'confirmed', 'S',
         now() - interval '2 minutes', now() - interval '1 minute', now() + interval '2 hours', $4, $5,
         decode(repeat('ab', 32), 'hex'), $6, 60, 1, $7)`,
      [o.ws, o.variant, o.channel, `pub-${randomBytes(6).toString("hex")}`, o.version, U.editor, part],
    );
  }
  await client.query("COMMIT");
}
