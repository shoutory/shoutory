import { permissionsOfScopes, SCOPES } from "@shoutory/core/authz/scopes";
import { z } from "zod";
import { generateApiKey } from "../../auth/api-key.js";
import type { AuthService } from "../../auth/auth.js";
import { callDefiner, callDefinerRows, holdSession } from "../../errors/definer-refusal.js";
import { type App, defineRoute } from "../../http/define-route.js";
import { createdAnswer, pageAnswer, pageQuery, printable } from "../../http/input.js";

const uuid = z.uuid().transform((id) => id.toLowerCase());
const workspaceParams = z.strictObject({ workspace_id: uuid });
const organizationParams = z.strictObject({ organization_id: uuid });
const keyParams = z.strictObject({ key_id: uuid });

// An expiry and a reason for having none exclude each other; the database repeats every bound.
const createBody = z
  .strictObject({
    name: printable(100),
    scopes: z.array(z.enum(SCOPES)).min(1).max(SCOPES.length),
    workspace_ids: z.array(uuid).min(1).max(50),
    expires_at: z.iso.datetime({ offset: true }).optional(),
    never_expires_reason: printable(500).optional(),
  })
  .refine((made) => made.expires_at === undefined || made.never_expires_reason === undefined, {
    message: "an expiry and a reason for no expiry exclude each other",
  });
const reassignBody = z.strictObject({ user_id: uuid });

const LIST = "SELECT * FROM app.api_key_list($1, $2, $3)";

function registerList(app: App): void {
  defineRoute(app, {
    method: "get",
    path: "/api/v1/workspaces/{workspace_id}/api-keys",
    policy: "session",
    access: { workspace: "workspace_id", permission: "developers.manage" },
    params: workspaceParams,
    query: pageQuery,
    handler: async ({ c, tx, scope, query }) => {
      const rows = await callDefinerRows(tx, LIST, [scope.workspaceId, query.limit, query.cursor ?? null]);
      return pageAnswer(c, rows, query.limit);
    },
  });
}

// The key is answered once, here, and never stored in the clear: only its keyed hash reaches the database.
function registerCreate(app: App, auth: AuthService): void {
  defineRoute(app, {
    method: "post",
    path: "/api/v1/organizations/{organization_id}/api-keys",
    policy: "step_up",
    access: "user",
    params: organizationParams,
    body: createBody,
    handler: ({ c, params, body, clientAddress, inUserTx }) =>
      inUserTx(async (tx) => {
        await holdSession(tx, c.get("session").id);
        const made = generateApiKey();
        const row = await callDefiner<{ id: string }>(
          tx,
          "SELECT app.create_api_key($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) AS id",
          [
            params.organization_id,
            body.name,
            body.scopes,
            permissionsOfScopes(body.scopes),
            body.workspace_ids,
            body.expires_at ?? null,
            body.never_expires_reason ?? null,
            made.publicId,
            auth.keyDigest(made.secret),
            c.get("requestId"),
            auth.ipHmac(clientAddress),
          ],
        );
        c.header("Cache-Control", "no-store");
        return createdAnswer(c, { id: row.id, key: made.key, public_id: made.publicId }, false);
      }),
  });
}

function registerChanges(app: App, auth: AuthService): void {
  defineRoute(app, {
    method: "delete",
    path: "/api/v1/api-keys/{key_id}",
    policy: "session",
    access: "user",
    params: keyParams,
    handler: ({ c, params, clientAddress, inUserTx }) =>
      inUserTx(async (tx) => {
        await callDefiner(tx, "SELECT app.revoke_api_key($1, $2, $3)", [
          params.key_id,
          c.get("requestId"),
          auth.ipHmac(clientAddress),
        ]);
      }),
  });
  defineRoute(app, {
    method: "post",
    path: "/api/v1/api-keys/{key_id}/reassign",
    policy: "step_up",
    access: "user",
    params: keyParams,
    body: reassignBody,
    handler: ({ c, params, body, clientAddress, inUserTx }) =>
      inUserTx(async (tx) => {
        await holdSession(tx, c.get("session").id);
        await callDefiner(tx, "SELECT app.reassign_api_key($1, $2, $3, $4)", [
          params.key_id,
          body.user_id,
          c.get("requestId"),
          auth.ipHmac(clientAddress),
        ]);
        return { id: params.key_id, creator_id: body.user_id };
      }),
  });
}

export function registerApiKeys(app: App, auth: AuthService): void {
  registerList(app);
  registerCreate(app, auth);
  registerChanges(app, auth);
}
