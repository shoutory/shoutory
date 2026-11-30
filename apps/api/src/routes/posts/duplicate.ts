import { type Draft, draftSchema } from "@shoutory/core/content";
import type { TenantTx } from "@shoutory/db/context";
import { z } from "zod";
import { Refusal } from "../../errors/refusal.js";
import { type App, defineRoute } from "../define-route.js";
import { requireIdempotencyKey } from "../idempotency-key.js";
import { callDefiner } from "./posts.js";
import { livePost } from "./preconditions.js";
import { type Providers, recordedDraft, resolveDraft } from "./resolve.js";

// A copy is a new draft of the source's current version, or of the body the composer sends when the source has unsaved
// edits. No schedule, approval or operation is copied. The channels nobody can reach any more are left out and named. Every
// write runs in the one transaction of the request, so a copy that fails part way leaves no post behind.
const params = z.strictObject({
  workspace_id: z.uuid().transform((id) => id.toLowerCase()),
  post_id: z.uuid().transform((id) => id.toLowerCase()),
});
const body = z.strictObject({ draft: draftSchema.optional() });
const UNREACHABLE = ["disabled", "disconnected", "revoked_by_provider"];

async function withoutUnreachable(tx: TenantTx, workspaceId: string, draft: Draft) {
  const ids = [...new Set(draft.variants.map((variant) => variant.channel_id.toLowerCase()))];
  const found = await tx.query<{ id: string }>(
    `SELECT id FROM app.channels WHERE workspace_id = $1 AND id = ANY ($2::uuid[]) AND connection_state = ANY ($3::text[])`,
    [workspaceId, ids, UNREACHABLE],
  );
  const gone = new Set(found.rows.map((row) => row.id));
  const kept: Draft = {
    variants: draft.variants.filter((variant) => !gone.has(variant.channel_id.toLowerCase())),
  };
  return { kept, dropped: ids.filter((id) => gone.has(id)) };
}

// The labels, and the campaign while it is active, of the source go to the copy through the same definers as an attach.
async function copyAttributes(tx: TenantTx, workspaceId: string, from: string, to: string): Promise<void> {
  try {
    // One statement sets the source's labels that still exist, so a label deleted meanwhile is not carried over.
    await callDefiner(
      tx,
      `SELECT app.post_labels_set($1, $2, coalesce((SELECT array_agg(j.label_id) FROM app.post_labels AS j
         JOIN app.labels AS l ON l.workspace_id = j.workspace_id AND l.id = j.label_id
         WHERE j.workspace_id = $1 AND j.post_id = $3), '{}'))`,
      [workspaceId, to, from],
    );
  } catch (error) {
    // A label that goes away between the read and the set is a change under the copy, not a missing post.
    if (error instanceof Refusal && error.code === "not_found") {
      throw new Refusal("conflict", "a label changed while the copy was made", {
        cause: error,
        details: { reason: "version_changed" },
      });
    }
    throw error;
  }
  const campaign = await tx.query<{ campaign_id: string }>(
    `SELECT p.campaign_id FROM app.posts AS p JOIN app.campaigns AS k ON k.workspace_id = p.workspace_id AND k.id = p.campaign_id
      WHERE p.workspace_id = $1 AND p.id = $2 AND k.archived_at IS NULL`,
    [workspaceId, from],
  );
  const active = campaign.rows[0]?.campaign_id;
  if (active !== undefined)
    await callDefiner(tx, "SELECT app.post_campaign_set($1, $2, $3)", [workspaceId, to, active]);
}

export function registerDuplicate(app: App, providers: Providers, now: () => Date): void {
  defineRoute(app, {
    method: "post",
    path: "/api/v1/workspaces/{workspace_id}/posts/{post_id}/duplicate",
    policy: "session",
    access: { workspace: "workspace_id", permission: "posts.edit" },
    params,
    body,
    status: 201,
    handler: async ({ c, tx, scope, params: path, body: given }) => {
      requireIdempotencyKey(c);
      const source = await livePost(tx, scope, path.post_id);
      const draft =
        given.draft ?? (await recordedDraft(tx, scope.workspaceId, path.post_id, source.current_version_id));
      const { kept, dropped } = await withoutUnreachable(tx, scope.workspaceId, draft);
      if (kept.variants.length === 0) {
        throw new Refusal("unprocessable_content", "every channel of the copy is unreachable", {
          details: { reason: "no_channel_left" },
        });
      }
      const { snapshot, hash } = await resolveDraft(tx, scope.workspaceId, kept, providers, now());
      const made = await callDefiner<{ post_id: string; version_id: string }>(
        tx,
        "SELECT * FROM app.post_create($1, $2::jsonb, $3)",
        [scope.workspaceId, JSON.stringify(snapshot), hash],
      );
      await copyAttributes(tx, scope.workspaceId, path.post_id, made.post_id);
      return c.json({ data: { id: made.post_id, version_id: made.version_id, dropped } }, 201, {
        ETag: `"${made.version_id}"`,
      });
    },
  });
}
