import type { AuditAction } from "@shoutory/core/audit/actions";
import { labelInput, labelUpdateInput } from "@shoutory/core/content/labels";
import type { TenantTx } from "@shoutory/db/context";
import type { Context } from "hono";
import { z } from "zod";
import { callDefiner } from "../../errors/definer-refusal.js";
import { Refusal } from "../../errors/refusal.js";
import { type App, type AppEnv, defineRoute, EDIT } from "../../http/define-route.js";
import { requireIdempotencyKey } from "../../http/idempotency-key.js";
import { boundSearch, foldedMatch, searchText } from "../../http/input.js";

// Labels are coloured names a post carries. Reads need posts.view and every write posts.edit; the definers write and check
// the caller again. Each write audits after the definer, so the audit lock comes last.
const uuid = z.uuid().transform((id) => id.toLowerCase());
const workspaceParams = z.strictObject({ workspace_id: uuid });
const labelParams = z.strictObject({ workspace_id: uuid, label_id: uuid });
const BASE = "/api/v1/workspaces/{workspace_id}/labels";
export const VIEW = { workspace: "workspace_id", permission: "posts.view" } as const;
export type IpHmac = (address: string) => Buffer;
export interface LabelOptions {
  auth: { ipHmac: IpHmac };
}

// The cap of 100 labels bounds the list, so it has no cursor.
const LABELS = `SELECT l.id, l.name, l.colour, l.version,
    (SELECT count(*)::int FROM app.post_labels AS j
      JOIN app.posts AS p ON p.workspace_id = j.workspace_id AND p.id = j.post_id AND p.deleted_at IS NULL
      WHERE j.workspace_id = l.workspace_id AND j.label_id = l.id) AS post_count
  FROM app.labels AS l WHERE l.workspace_id = $1 AND ($2::uuid IS NULL OR l.id = $2::uuid)
    AND ${foldedMatch("$3", "app.search_fold(l.name)")}
  ORDER BY lower(l.name), l.id LIMIT 100`;
const listQuery = z.strictObject({ q: searchText().optional() });

export const audited = (
  tx: TenantTx,
  request: { c: Context<AppEnv>; ipHmac: IpHmac; address: string },
  [resource, action, id]: readonly [string, AuditAction, string],
  details: Record<string, string> = {},
) =>
  tx.query("SELECT app.audit_insert($1, $2, $3, $4, $5, $6::jsonb)", [
    action,
    resource,
    id,
    request.c.get("requestId"),
    request.ipHmac(request.address),
    JSON.stringify(details),
  ]);

async function readLabel(tx: TenantTx, workspaceId: string, labelId: string) {
  const row = (await tx.query(LABELS, [workspaceId, labelId, null])).rows[0];
  if (row === undefined) throw new Refusal("not_found", "label row not visible");
  return row;
}

const SAVE = "SELECT * FROM app.label_save($1, $2, $3, $4, $5)";

function registerCreate(app: App, ipHmac: IpHmac): void {
  defineRoute(app, {
    method: "post",
    path: BASE,
    policy: "session",
    access: EDIT,
    params: workspaceParams,
    body: labelInput,
    status: 201,
    handler: async ({ c, tx, scope, body, clientAddress }) => {
      requireIdempotencyKey(c);
      const args = [scope.workspaceId, null, body.name, body.colour, null];
      const made = await callDefiner<{ label_id: string }>(tx, SAVE, args);
      const id = made.label_id;
      await audited(tx, { c, ipHmac, address: clientAddress }, ["label", "label.created", id]);
      return readLabel(tx, scope.workspaceId, id);
    },
  });
}

function registerChange(app: App, ipHmac: IpHmac): void {
  defineRoute(app, {
    method: "put",
    path: `${BASE}/{label_id}`,
    policy: "session",
    access: EDIT,
    params: labelParams,
    body: labelUpdateInput,
    handler: async ({ c, tx, scope, params, body, clientAddress }) => {
      const args = [scope.workspaceId, params.label_id, body.name, body.colour, body.version];
      await callDefiner(tx, SAVE, args);
      const id = params.label_id;
      await audited(tx, { c, ipHmac, address: clientAddress }, ["label", "label.updated", id]);
      return readLabel(tx, scope.workspaceId, id);
    },
  });
  defineRoute(app, {
    method: "delete",
    path: `${BASE}/{label_id}`,
    policy: "session",
    access: EDIT,
    params: labelParams,
    handler: async ({ c, tx, scope, params, clientAddress }) => {
      const args = [scope.workspaceId, params.label_id];
      const gone = await callDefiner<{ posts: number }>(tx, "SELECT app.label_delete($1, $2) AS posts", args);
      const id = params.label_id;
      await audited(tx, { c, ipHmac, address: clientAddress }, ["label", "label.deleted", id]);
      return { posts: gone.posts };
    },
  });
}

export function registerLabels(app: App, options: LabelOptions): void {
  registerCreate(app, options.auth.ipHmac);
  registerChange(app, options.auth.ipHmac);
  defineRoute(app, {
    method: "get",
    path: BASE,
    policy: "session",
    access: VIEW,
    params: workspaceParams,
    query: listQuery,
    handler: async ({ c, tx, scope, query }) => {
      await boundSearch(tx, query.q);
      return c.json({ data: (await tx.query(LABELS, [scope.workspaceId, null, query.q ?? null])).rows });
    },
  });
}
