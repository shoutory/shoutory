import { z } from "zod";
import type { AuthService } from "../../auth/auth.js";
import { digestOfSecret, newSecret } from "../../portal/session.js";
import { type App, defineRoute } from "../define-route.js";
import { callDefiner } from "../definer-refusal.js";
import { pageAnswer, pageQuery } from "../input.js";

// The agency side of the share links. Every route needs settings.manage and the definers check the rank again. The
// link is shown once, in the answer to its creation: only the digest of its token is stored, so nothing can show it
// again, and a list never carries a token, a digest or a device.
const BASE = "/api/v1/workspaces/{workspace_id}/share-links";
const MANAGE = { workspace: "workspace_id", permission: "settings.manage" } as const;
const lowerUuid = z.uuid().transform((id) => id.toLowerCase());
const params = z.strictObject({ workspace_id: lowerUuid });
const linkParams = z.strictObject({ workspace_id: lowerUuid, link_id: lowerUuid });
const KINDS = ["calendar", "preview"] as const;
const createBody = z.strictObject({
  kind: z.enum(KINDS),
  post_id: lowerUuid.optional(),
  expires_in_days: z.int().min(1).max(90),
});
const listQuery = pageQuery.extend({ kind: z.enum(KINDS).optional() });

const LIST = `SELECT l.id, l.kind, l.expires_at, l.revoked_at, l.consumed_at, l.created_at,
    (SELECT left(v.snapshot -> 'draft' -> 'variants' -> 0 ->> 'text', 80) FROM app.share_link_items AS i
      JOIN app.post_versions AS v ON v.workspace_id = i.workspace_id AND v.id = i.version_id
      WHERE i.workspace_id = l.workspace_id AND i.link_id = l.id) AS post_title
  FROM app.share_links AS l
  WHERE l.workspace_id = $1 AND ($2::uuid IS NULL OR l.id < $2) AND ($3::text IS NULL OR l.kind = $3)
  ORDER BY l.id DESC LIMIT $4`;

export function registerShareLinks(app: App, auth: AuthService): void {
  defineRoute(app, {
    method: "get",
    path: BASE,
    policy: "session",
    access: MANAGE,
    params,
    query: listQuery,
    handler: async ({ c, tx, scope, query }) => {
      const found = await tx.query(LIST, [
        scope.workspaceId,
        query.cursor ?? null,
        query.kind ?? null,
        query.limit,
      ]);
      return pageAnswer(c, found.rows, query.limit);
    },
  });
  defineRoute(app, {
    method: "post",
    path: BASE,
    policy: "session",
    access: MANAGE,
    status: 201,
    params,
    body: createBody,
    handler: async ({ tx, scope, body }) => {
      const token = newSecret();
      await callDefiner(
        tx,
        "SELECT app.create_share_link($1, $2, $3, now() + make_interval(days => $4), $5) AS made",
        [scope.workspaceId, body.kind, body.post_id ?? null, body.expires_in_days, digestOfSecret(token)],
      );
      return { url: `${auth.publicOrigin}/share/${body.kind}#token=${token}` };
    },
  });
  defineRoute(app, {
    method: "post",
    path: `${BASE}/{link_id}/revoke`,
    policy: "session",
    access: MANAGE,
    params: linkParams,
    handler: async ({ tx, scope, params: path }) => {
      await callDefiner(tx, "SELECT app.revoke_share_link($1, $2)", [scope.workspaceId, path.link_id]);
      return { id: path.link_id };
    },
  });
}
