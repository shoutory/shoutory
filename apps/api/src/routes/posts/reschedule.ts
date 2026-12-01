import { z } from "zod";
import { type App, defineRoute, EDIT } from "../define-route.js";
import { callDefiner } from "../definer-refusal.js";
import { requireIdempotencyKey } from "../idempotency-key.js";
import { workspaceDue } from "../operations/operations.js";
import { livePost } from "./preconditions.js";

// The calendar's move of one target to a new local time. The person's time and zone give the instant (a time that does
// not exist or happens twice is refused for them to pick), the definer decides by the ledger state whether the target may
// move, and `expected_due_at` is the time the person saw: a target moved meanwhile answers version_changed.
const uuid = z.uuid().transform((id) => id.toLowerCase());
const params = z.strictObject({ workspace_id: uuid, post_id: uuid });
const body = z.strictObject({
  variant_id: uuid,
  local_due: z.string().max(32),
  due_tz: z.string().max(64).optional(),
  fold: z.enum(["earlier", "later"]).optional(),
  expected_due_at: z.iso.datetime(),
});

export function registerReschedule(app: App, ipHmac: (address: string) => Buffer): void {
  defineRoute(app, {
    method: "post",
    path: "/api/v1/workspaces/{workspace_id}/posts/{post_id}/reschedule",
    policy: "session",
    access: EDIT,
    params,
    body,
    handler: async ({ c, tx, scope, params: ids, body: moved, clientAddress }) => {
      requireIdempotencyKey(c);
      await livePost(tx, scope, ids.post_id);
      const { chosen, ...due } = await workspaceDue(
        tx,
        scope.workspaceId,
        moved.local_due,
        moved.fold,
        moved.due_tz,
      );
      await callDefiner(tx, "SELECT app.post_reschedule($1, $2, $3::jsonb)", [
        scope.workspaceId,
        moved.variant_id,
        JSON.stringify({
          ...due,
          variant_id: moved.variant_id,
          post_id: ids.post_id,
          expected_due_at: moved.expected_due_at,
          ...(chosen === null ? {} : { due_disambiguation: chosen }),
        }),
      ]);
      await tx.query("SELECT app.audit_insert('post.rescheduled', 'post', $1, $2, $3, $4::jsonb)", [
        ids.post_id,
        c.get("requestId"),
        ipHmac(clientAddress),
        JSON.stringify({ variant_id: moved.variant_id }),
      ]);
      return { post_id: ids.post_id, variant_id: moved.variant_id, ...due, due_disambiguation: chosen };
    },
  });
}
