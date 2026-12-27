import type { TenantTx } from "@shoutory/db/context";
import { z } from "zod";

const authored = z.object({ author_kind: z.string(), author_id: z.string().nullable() });

// The names of those who still work here: a seat in the workspace, or the organization's Owner or Admin, who holds none.
// The name itself comes from the definer the audit log names people with; this role reads no user row.
const NAMES = `SELECT l.id, l.name FROM app.audit_actor_labels(ARRAY(
  SELECT m.user_id FROM app.workspace_members AS m
    WHERE m.workspace_id = $1 AND m.status = 'active' AND m.user_id = ANY ($2::uuid[])
  UNION SELECT o.user_id FROM app.workspaces AS w
    JOIN app.organization_members AS o ON o.organization_id = w.organization_id
    WHERE w.id = $1 AND o.org_role IN ('owner', 'admin') AND o.user_id = ANY ($2::uuid[]))) AS l`;

/**
 * Each post with its author's name, null for one who has left or is no person. For a signed-in person's answer only:
 * a name is never given to a key or an app.
 */
export async function withAuthorNames<R>(
  tx: TenantTx,
  workspaceId: string,
  posts: readonly R[],
): Promise<(R & { author_name: string | null })[]> {
  const people = posts.map((post) => authored.parse(post)).filter((post) => post.author_kind === "user");
  const ids = [...new Set(people.flatMap((post) => (post.author_id === null ? [] : [post.author_id])))];
  const found = await tx.query<{ id: string; name: string }>(NAMES, [workspaceId, ids]);
  const names = new Map(found.rows.map((row) => [row.id, row.name]));
  return posts.map((post) => ({
    ...post,
    author_name: names.get(authored.parse(post).author_id ?? "") ?? null,
  }));
}
