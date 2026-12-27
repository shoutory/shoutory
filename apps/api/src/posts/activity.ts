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
  "post.went_out",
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
      // What a person chose for a send that was not clear.
      resolution: z
        .enum([
          "attest_published",
          "attest_not_executed",
          "supersede",
          "dismiss",
          "publish_late",
          "reschedule",
          "drop",
          "confirm_removed",
        ])
        .optional(),
      // A client's decision through a link a member copied; the name is null for a member who was erased.
      handed_by: z.object({ name: z.string().nullable() }).optional(),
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
  /** A decision on a request, or for a resolved operation the kind the person chose. */
  decision: NonNullable<Entry["decision"] | Entry["resolution"]> | null;
  older_removed: boolean;
  has_more: boolean;
  handed: boolean;
  handed_name: string | null;
}

const nameOf = (name: string | null): string | null => (name === null ? null : cleanName(name) || null);

const entryOf = (row: Row): Entry => ({
  at: row.at.toISOString(),
  action: row.action,
  actor: { type: row.actor_type, name: nameOf(row.actor_name) },
  ...(row.decision === null
    ? {}
    : row.action === "operation.resolved"
      ? { resolution: row.decision as NonNullable<Entry["resolution"]> }
      : { decision: row.decision as NonNullable<Entry["decision"]> }),
  ...(row.handed ? { handed_by: { name: nameOf(row.handed_name) } } : {}),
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
