import { z } from "zod";
import type { AuthService } from "../../auth/auth.js";
import { appBody, vetApp } from "../../auth/oauth-provider/client-metadata.js";
import { callDefiner, callDefinerRows } from "../../errors/definer-refusal.js";
import { Refusal } from "../../errors/refusal.js";
import { type App, defineRoute } from "../../http/define-route.js";
import { createdAnswer, printable } from "../../http/input.js";

const uuid = z.uuid().transform((id) => id.toLowerCase());
const workspaceParams = z.strictObject({ workspace_id: uuid });
const appParams = z.strictObject({ client_id: z.string().min(1).max(128) });
const renameBody = z.strictObject({ name: printable(100) });
const MANAGE = { workspace: "workspace_id", permission: "developers.manage" } as const;

const MADE = z.object({ client_id: z.string().min(1).max(128) });

type AppRow = {
  client_id: string;
  name: string | null;
  redirect_uris: string[];
  application_type: string | null;
  created_at: Date;
  grants: number;
};

const answerOf = (row: AppRow) => ({
  client_id: row.client_id,
  name: row.name,
  redirect_uris: row.redirect_uris,
  application_type: row.application_type,
  created_at: row.created_at.toISOString(),
  connections: row.grants,
});

function registerList(app: App): void {
  defineRoute(app, {
    method: "get",
    path: "/api/v1/workspaces/{workspace_id}/oauth-apps",
    policy: "session",
    access: MANAGE,
    params: workspaceParams,
    handler: async ({ c, tx, scope }) => {
      const rows = await callDefinerRows<AppRow>(tx, "SELECT * FROM app.oauth_app_list($1)", [
        scope.workspaceId,
      ]);
      return c.json({ data: rows.map(answerOf), meta: { next_cursor: null } }, 200);
    },
  });
}

// The cap is checked and the row claimed under one workspace lock, so two creates cannot both pass at 19. The library
// writes the row on its own connection between the two; a row it wrote and nobody claimed is never shown and is removed
// by the unused-client purge.
function registerCreate(app: App, auth: AuthService): void {
  defineRoute(app, {
    method: "post",
    path: "/api/v1/workspaces/{workspace_id}/oauth-apps",
    policy: "session",
    access: MANAGE,
    params: workspaceParams,
    body: appBody,
    handler: async ({ c, tx, scope, body, clientAddress }) => {
      const vetted = vetApp(body);
      if (!vetted.ok) throw new Refusal("validation_failed", "the app is not valid");
      await callDefiner(tx, "SELECT app.oauth_app_reserve($1)", [scope.workspaceId]);
      const made = MADE.parse(await auth.library.api.registerOAuthClient({ body: vetted.metadata }));
      await callDefiner(tx, "SELECT app.oauth_app_claim($1, $2, $3, $4)", [
        scope.workspaceId,
        made.client_id,
        c.get("requestId"),
        auth.ipHmac(clientAddress),
      ]);
      return createdAnswer(c, { client_id: made.client_id }, false);
    },
  });
}

function registerChanges(app: App, auth: AuthService): void {
  defineRoute(app, {
    method: "patch",
    path: "/api/v1/oauth-apps/{client_id}",
    policy: "session",
    access: "user",
    params: appParams,
    body: renameBody,
    handler: ({ c, params, body, clientAddress, inUserTx }) =>
      inUserTx(async (tx) => {
        await callDefiner(tx, "SELECT app.oauth_app_rename($1, $2, $3, $4)", [
          params.client_id,
          body.name,
          c.get("requestId"),
          auth.ipHmac(clientAddress),
        ]);
        return { client_id: params.client_id, name: body.name.trim() };
      }),
  });
  defineRoute(app, {
    method: "delete",
    path: "/api/v1/oauth-apps/{client_id}",
    policy: "step_up",
    access: "user",
    params: appParams,
    handler: ({ c, params, clientAddress, inUserTx }) =>
      inUserTx(async (tx) => {
        await callDefiner(tx, "SELECT app.oauth_app_delete($1, $2, $3)", [
          params.client_id,
          c.get("requestId"),
          auth.ipHmac(clientAddress),
        ]);
      }),
  });
}

export function registerOAuthApps(app: App, auth: AuthService): void {
  registerList(app);
  registerCreate(app, auth);
  registerChanges(app, auth);
}
