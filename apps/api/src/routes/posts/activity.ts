import { cleanName } from "@shoutory/core/names/clean-name";
import type { TenantTx } from "@shoutory/db/context";
import { z } from "zod";

// The closed list: what the database function selects, and the two entries it derives from the post itself.
const ACTIONS = [
  "post.created",
  "post.edited",
  "post.scheduled",
  "post.publish_now",
  "post.queued",
  "post.unscheduled",
  "post.rescheduled",
  "post.discarded",
  "post.resumed",
  "post.held",
  "post.released",
  "post.edit_requested",
  "post.delete_requested",
  "approval.requested",
  "approval.decided",
  "approval.undone",
  "approval.withdrawn",
  "approval.ask_cancelled",
  "operation.cancelled",
  "operation.resolved",
] as const;

export const activitySchema = z.object({
  entries: z.array(
    z.object({
      at: z.string(),
      action: z.enum(ACTIONS),
      actor: z.object({
        type: z.enum(["member", "client", "api_key", "app", "removed"]),
        // Null for a person who was erased, a client with no name, or a key or app that is gone.
        name: z.string().nullable(),
      }),
      decision: z.enum(["approve", "request_changes", "reject"]).optional(),
    }),
  ),
  older_removed: z.boolean(),
  has_more: z.boolean(),
});

type Activity = z.infer<typeof activitySchema>;
type Entry = Activity["entries"][number];

interface Row {
  at: Date;
  action: Entry["action"];
  actor_type: Entry["actor"]["type"];
  actor_name: string | null;
  decision: NonNullable<Entry["decision"]> | null;
  older_removed: boolean;
  has_more: boolean;
}

const entryOf = (row: Row): Entry => ({
  at: row.at.toISOString(),
  action: row.action,
  actor: { type: row.actor_type, name: row.actor_name === null ? null : cleanName(row.actor_name) || null },
  ...(row.decision === null ? {} : { decision: row.decision }),
});

export async function activityOf(
  tx: TenantTx,
  workspaceId: string,
  postId: string,
  now: Date,
): Promise<Activity> {
  const { rows } = await tx.query<Row>("SELECT * FROM app.post_activity($1, $2, $3)", [
    workspaceId,
    postId,
    now,
  ]);
  return {
    entries: rows.map(entryOf),
    older_removed: rows[0]?.older_removed ?? false,
    has_more: rows[0]?.has_more ?? false,
  };
}
