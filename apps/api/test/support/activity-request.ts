import type { McpWorld } from "./mcp-world.js";

/** A decided approval request of a post, so an audit row planted for it names a request that is there. */
export async function plantRequest(w: McpWorld, post: string): Promise<string> {
  const made = await w.fx.admin((a) =>
    a.query(
      `INSERT INTO app.approval_requests (workspace_id, post_id, version_id, kind, policy_version, step_plan, state,
         variant_fingerprints, requested_by)
       SELECT p.workspace_id, p.id, v.id, 'publish', 1, '[]'::jsonb, 'approved', '{}'::jsonb, $2
         FROM app.posts AS p JOIN app.post_versions AS v ON v.post_id = p.id
         WHERE p.id = $1 ORDER BY v.version_no LIMIT 1
       RETURNING id`,
      [post, w.owner.id],
    ),
  );
  return (made.rows[0] as { id: string }).id;
}
