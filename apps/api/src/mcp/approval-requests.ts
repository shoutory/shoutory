import { z } from "zod";
import type { ResolvedKey } from "../auth/api-key.js";
import type { Call } from "./call.js";

const NEWEST_OPEN = `SELECT DISTINCT ON (post_id) post_id, id, kind FROM app.approval_requests
  WHERE workspace_id = $1 AND post_id = ANY($2::uuid[]) AND state = 'open'
  ORDER BY post_id, created_at DESC, id DESC`;

export const approvalRequest = z.object({
  id: z.string(),
  kind: z.enum(["publish", "edit", "delete", "budget"]),
  reason: z.literal("over_budget").optional(),
});
type ApprovalRequest = z.infer<typeof approvalRequest>;

// The request that holds each post, under the id decide_approval takes.
export async function openRequests(
  call: Call,
  key: ResolvedKey,
  workspace: string,
  posts: readonly string[],
): Promise<Map<string, ApprovalRequest>> {
  const rows = await call.scoped(key, workspace, { write: false, permission: "posts.view" }, async (tx) => {
    const found = await tx.query<{ post_id: string; id: string; kind: ApprovalRequest["kind"] }>(
      NEWEST_OPEN,
      [workspace, posts],
    );
    return found.rows;
  });
  return new Map(
    rows.map(({ post_id, id, kind }) => [
      post_id,
      { id, kind, ...(kind === "budget" ? { reason: "over_budget" as const } : {}) },
    ]),
  );
}
