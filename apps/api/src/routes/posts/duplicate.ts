import { type Draft, draftSchema } from "@shoutory/core/content";
import type { TenantTx } from "@shoutory/db/context";
import { z } from "zod";
import { callDefiner } from "../../errors/definer-refusal.js";
import { Refusal } from "../../errors/refusal.js";
import { type App, defineRoute, EDIT } from "../../http/define-route.js";
import { requireIdempotencyKey } from "../../http/idempotency-key.js";
import { livePost } from "../../posts/preconditions.js";
import { type Providers, recordedDraft, resolveDraft } from "../../posts/resolve.js";
import { withoutUnreachable } from "./reachable.js";

// A copy is a new draft of the source's current version, or of the body the composer sends when the source has unsaved
// edits. No schedule, approval or operation is copied. The channels nobody can reach any more are left out and named. Every
// write runs in the one transaction of the request, so a copy that fails part way leaves no post behind.
const params = z.strictObject({
  workspace_id: z.uuid().transform((id) => id.toLowerCase()),
  post_id: z.uuid().transform((id) => id.toLowerCase()),
});
const body = z.strictObject({ draft: draftSchema.optional() });
// Where some channels did not get the post and will not by themselves, while others have it, may have it or will get it,
// only the first kind is copied, so that sending the copy repeats nothing. With no channel of the first kind it is a new
// use of the post, and every channel is copied.
async function unrepeated(tx: TenantTx, workspaceId: string, postId: string, draft: Draft) {
  const found = await tx.query<{ channel_id: string; unsent: boolean }>(
    `SELECT v.channel_id, bool_and(app.calendar_state(v.workspace_id, v.id, v.schedule_state)
         = ANY ('{draft,failed,missed,cancelled}'::text[])) AS unsent
       FROM app.post_variants AS v WHERE v.workspace_id = $1 AND v.post_id = $2 GROUP BY v.channel_id`,
    [workspaceId, postId],
  );
  const others = new Set(found.rows.filter((row) => !row.unsent).map((row) => row.channel_id));
  const split = others.size > 0 && others.size < found.rows.length;
  const repeats = (variant: Draft["variants"][number]) =>
    split && others.has(variant.channel_id.toLowerCase());
  return {
    split,
    wanted: { variants: draft.variants.filter((variant) => !repeats(variant)) },
    notRepeated: [...new Set(draft.variants.filter(repeats).map((v) => v.channel_id.toLowerCase()))],
  };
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
    access: EDIT,
    params,
    body,
    status: 201,
    handler: async ({ c, tx, scope, params: path, body: given }) => {
      requireIdempotencyKey(c);
      const source = await livePost(tx, scope, path.post_id);
      const draft =
        given.draft ?? (await recordedDraft(tx, scope.workspaceId, path.post_id, source.current_version_id));
      const { split, wanted, notRepeated } = await unrepeated(tx, scope.workspaceId, path.post_id, draft);
      const { kept, dropped } = await withoutUnreachable(tx, scope.workspaceId, wanted);
      if (kept.variants.length === 0) {
        throw new Refusal("unprocessable_content", "no channel of the copy can be reached", {
          details: { reason: split ? "unsent_unreachable" : "no_channel_left" },
        });
      }
      // The source's uses, so a text the body leaves out stays as the source has it.
      const { snapshot, hash } = await resolveDraft(tx, scope.workspaceId, kept, providers, now(), {
        postId: path.post_id,
      });
      const made = await callDefiner<{ post_id: string; version_id: string }>(
        tx,
        "SELECT * FROM app.post_create($1, $2::jsonb, $3)",
        [scope.workspaceId, JSON.stringify(snapshot), hash],
      );
      await copyAttributes(tx, scope.workspaceId, path.post_id, made.post_id);
      const data = {
        id: made.post_id,
        version_id: made.version_id,
        dropped,
        not_repeated: notRepeated,
      };
      return c.json({ data }, 201, { ETag: `"${made.version_id}"` });
    },
  });
}
