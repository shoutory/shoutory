import type { Draft } from "@shoutory/core/content";
import type { TenantTx } from "@shoutory/db/context";

const UNREACHABLE = ["disabled", "disconnected", "revoked_by_provider", "pending_confirmation"];

/**
 * The variants of a draft whose channel is still in the workspace and can be reached, and the channels left out: one that
 * was deleted, belongs to another workspace, or can no longer take a post. A foreign id is dropped without being read.
 */
export async function withoutUnreachable(tx: TenantTx, workspaceId: string, draft: Draft) {
  const ids = [...new Set(draft.variants.map((variant) => variant.channel_id.toLowerCase()))];
  const found = await tx.query<{ id: string }>(
    `SELECT id FROM app.channels WHERE workspace_id = $1 AND id = ANY ($2::uuid[]) AND connection_state <> ALL ($3::text[])`,
    [workspaceId, ids, UNREACHABLE],
  );
  const reachable = new Set(found.rows.map((row) => row.id));
  const kept: Draft = {
    variants: draft.variants.filter((variant) => reachable.has(variant.channel_id.toLowerCase())),
  };
  return { kept, dropped: ids.filter((id) => !reachable.has(id)) };
}
