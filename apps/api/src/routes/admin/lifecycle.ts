import { withAdvisoryLock } from "@shoutory/db/locks";
import { z } from "zod";
import type { AuthService } from "../../auth/auth.js";
import { callDefiner, callDefinerRows } from "../../errors/definer-refusal.js";
import { type App, defineRoute } from "../../http/define-route.js";
import { requireIdempotencyKey } from "../../http/idempotency-key.js";
import { pageAnswer, pageQuery } from "../../http/input.js";

const uuid = z.uuid().transform((id) => id.toLowerCase());
const userParams = z.strictObject({ user_id: uuid });
const workspaceParams = z.strictObject({ workspace_id: uuid });
const suspension = z.strictObject({ suspended: z.boolean() });

interface LifecycleAdminDeps {
  readonly auth: Pick<AuthService, "ipHmac">;
  readonly now: () => number;
}

// The operator's users and workspaces. Each definer answers an instance admin only, and anyone else the same as a
// route that does not exist.
export function registerAdminLifecycle(app: App, deps: LifecycleAdminDeps): void {
  registerUsers(app, deps);
  registerWorkspaces(app, deps);
}

function registerUsers(app: App, deps: LifecycleAdminDeps): void {
  defineRoute(app, {
    method: "get",
    path: "/api/v1/admin/users",
    policy: "session",
    access: "user",
    query: pageQuery,
    handler: ({ c, query, inUserTx }) =>
      inUserTx(async (tx) => {
        const rows = await callDefinerRows<{ id: string }>(
          tx,
          "SELECT id, name, email, created_at, last_sign_in_at, suspended_at FROM app.instance_user_list($1, $2)",
          [query.cursor ?? null, query.limit],
        );
        return pageAnswer(c, rows, query.limit);
      }),
  });
  defineRoute(app, {
    method: "post",
    path: "/api/v1/admin/users/{user_id}/suspension",
    policy: "step_up",
    access: "user",
    params: userParams,
    body: suspension,
    handler: ({ c, params, body, clientAddress, inUserTx }) => {
      requireIdempotencyKey(c);
      return inUserTx(async (tx) => {
        const suspend = () =>
          callDefiner(tx, "SELECT app.instance_user_suspend($1, $2, $3, $4)", [
            params.user_id,
            body.suspended,
            c.get("requestId"),
            deps.auth.ipHmac(clientAddress),
          ]);
        // The lock an admin's erasure request takes, so neither passes while the other is half done.
        await withAdvisoryLock(tx, "instance_admins", suspend, "all");
        return { id: params.user_id, suspended: body.suspended };
      });
    },
  });
}

function registerWorkspaces(app: App, deps: LifecycleAdminDeps): void {
  defineRoute(app, {
    method: "get",
    path: "/api/v1/admin/workspaces",
    policy: "session",
    access: "user",
    query: pageQuery,
    handler: ({ c, query, inUserTx }) =>
      inUserTx(async (tx) => {
        const rows = await callDefinerRows<{ workspace_id: string }>(
          tx,
          `SELECT workspace_id, organization_id, name, member_count::int AS member_count, post_count::int AS post_count, deletion_requested_at,
                  purge_due_at, archived_at, held_by_operations, channels::int AS channels,
                  stored_bytes::float8 AS stored_bytes, published_30d::int AS published_30d, last_published_at
                  FROM app.instance_workspace_list($1, $2)`,
          [query.cursor ?? null, query.limit],
        );
        return pageAnswer(c, rows, query.limit, "workspace_id");
      }),
  });
  defineRoute(app, {
    method: "post",
    path: "/api/v1/admin/workspaces/{workspace_id}/restore",
    policy: "step_up",
    access: "user",
    params: workspaceParams,
    handler: ({ c, params, clientAddress, inUserTx }) => {
      requireIdempotencyKey(c);
      return inUserTx(async (tx) => {
        await callDefiner(tx, "SELECT app.instance_workspace_restore($1, $2, $3, $4)", [
          params.workspace_id,
          new Date(deps.now()),
          c.get("requestId"),
          deps.auth.ipHmac(clientAddress),
        ]);
        return { id: params.workspace_id };
      });
    },
  });
}
