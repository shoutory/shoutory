import type { TenantTx } from "@shoutory/db/context";
import { z } from "zod";
import { workspaceDue } from "../../context/workspace-time.js";
import { callDefiner } from "../../errors/definer-refusal.js";
import { type App, defineRoute, EDIT } from "../../http/define-route.js";
import { requireIdempotencyKey } from "../../http/idempotency-key.js";
import { livePost } from "../../posts/preconditions.js";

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
  confirm_approval_reset: z.boolean().optional(),
});

async function auditMoved(
  tx: TenantTx,
  done: { outcome: string; request_id: string | null },
  audit: { postId: string; variantId: string; requestId: string; ip: Buffer },
): Promise<void> {
  await tx.query("SELECT app.audit_insert('post.rescheduled', 'post', $1, $2, $3, $4::jsonb)", [
    audit.postId,
    audit.requestId,
    audit.ip,
    JSON.stringify({ variant_id: audit.variantId, outcome: done.outcome }),
  ]);
  if (done.request_id === null) return;
  await tx.query("SELECT app.audit_insert('approval.requested', 'approval_request', $1, $2, $3, $4::jsonb)", [
    done.request_id,
    audit.requestId,
    audit.ip,
    JSON.stringify({ post_id: audit.postId }),
  ]);
}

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
      const done = await callDefiner<{ outcome: string; request_id: string | null }>(
        tx,
        "SELECT outcome, request_id FROM app.post_reschedule($1, $2, $3::jsonb)",
        [
          scope.workspaceId,
          moved.variant_id,
          JSON.stringify({
            ...due,
            variant_id: moved.variant_id,
            post_id: ids.post_id,
            expected_due_at: moved.expected_due_at,
            ...(chosen === null ? {} : { due_disambiguation: chosen }),
            ...(moved.confirm_approval_reset === undefined
              ? {}
              : { confirm_approval_reset: moved.confirm_approval_reset }),
          }),
        ],
      );
      await auditMoved(tx, done, {
        postId: ids.post_id,
        variantId: moved.variant_id,
        requestId: c.get("requestId"),
        ip: ipHmac(clientAddress),
      });
      return {
        post_id: ids.post_id,
        variant_id: moved.variant_id,
        outcome: done.outcome,
        request_id: done.request_id,
        ...due,
        due_disambiguation: chosen,
      };
    },
  });
}
