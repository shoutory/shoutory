import { z } from "zod";
import type { AuthService } from "../../auth/auth.js";
import { Refusal } from "../../errors/refusal.js";
import { type App, defineRoute } from "../define-route.js";
import { callDefiner, callDefinerRows } from "../definer-refusal.js";
import { pageQuery } from "../input.js";

const uuid = z.uuid().transform((id) => id.toLowerCase());
const displayQuery = z.strictObject({
  client_id: z.string().min(1).max(256),
  oauth_query: z.string().min(1).max(4096).optional(),
});
const listQuery = pageQuery.extend({
  cursor: z.string().min(1).max(256).optional(),
  scope: z.enum(["mine", "workspace"]).default("mine"),
});
const grantParams = z.strictObject({ grant_id: uuid });
const clientParams = z.strictObject({ client_id: z.string().min(1).max(256) });

type DisplayRow = {
  name: string | null;
  uri: string | null;
  verified: boolean;
};

type GrantRow = {
  grant_id: string;
  client_id: string;
  client_name: string | null;
  client_uri: string | null;
  verified: boolean;
  workspace_id: string;
  workspace_name: string;
  user_id: string;
  user_name: string | null;
  scopes: string[];
  granted_at: Date;
  last_used_at: Date | null;
};

// Only the host of the app's own address is shown as its publisher, and only when it is a web address.
function publisherHost(uri: string | null): string | null {
  if (uri === null) return null;
  try {
    const url = new URL(uri);
    return url.protocol === "https:" || url.protocol === "http:" ? url.host : null;
  } catch {
    return null;
  }
}

// An unknown, disabled and mistyped client answer the same, so the page cannot be used to list clients.
function registerDisplay(app: App, auth: AuthService): void {
  defineRoute(app, {
    method: "get",
    path: "/api/oauth/client-display",
    policy: "session",
    access: "user",
    cookieOnly: true,
    query: displayQuery,
    handler: async ({ c, query, inUserTx }) => {
      const rows = await inUserTx((tx) =>
        callDefinerRows<DisplayRow>(tx, "SELECT * FROM app.oauth_client_display($1)", [query.client_id]),
      );
      const row = rows[0];
      if (row === undefined) throw new Refusal("not_found", "no such app");
      const scopes = query.oauth_query === undefined ? null : await auth.signedScopes(query.oauth_query);
      c.header("Cache-Control", "no-store");
      return c.json(
        {
          data: {
            client_id: query.client_id,
            name: row.name,
            publisher_host: publisherHost(row.uri),
            verified: row.verified,
            scopes,
          },
        },
        200,
      );
    },
  });
}

function groupsOf(rows: readonly GrantRow[]) {
  const groups = new Map<string, Record<string, unknown> & { grants: unknown[] }>();
  for (const row of rows) {
    const group = groups.get(row.client_id) ?? {
      client_id: row.client_id,
      name: row.client_name,
      publisher_host: publisherHost(row.client_uri),
      verified: row.verified,
      grants: [],
    };
    group.grants.push({
      id: row.grant_id,
      workspace_id: row.workspace_id,
      workspace_name: row.workspace_name,
      user_id: row.user_id,
      user_name: row.user_name,
      scopes: row.scopes,
      granted_at: row.granted_at.toISOString(),
      last_used_at: row.last_used_at === null ? null : row.last_used_at.toISOString(),
    });
    groups.set(row.client_id, group);
  }
  return [...groups.values()];
}

function registerList(app: App): void {
  defineRoute(app, {
    method: "get",
    path: "/api/me/connected-apps",
    policy: "session",
    access: "user",
    cookieOnly: true,
    query: listQuery,
    handler: async ({ c, query, inUserTx }) => {
      const rows = await inUserTx((tx) =>
        callDefinerRows<GrantRow>(tx, "SELECT * FROM app.connected_apps_list($1, $2, $3)", [
          query.scope,
          query.limit,
          query.cursor ?? null,
        ]),
      );
      const groups = groupsOf(rows);
      const last = rows[rows.length - 1];
      const next = groups.length === query.limit && last ? last.client_id : null;
      c.header("Cache-Control", "no-store");
      return c.json({ data: groups, meta: { next_cursor: next } }, 200);
    },
  });
}

function registerRevoke(app: App, auth: AuthService): void {
  defineRoute(app, {
    method: "delete",
    path: "/api/me/connected-apps/grants/{grant_id}",
    policy: "session",
    access: "user",
    cookieOnly: true,
    params: grantParams,
    handler: ({ c, params, clientAddress, inUserTx }) =>
      inUserTx(async (tx) => {
        await callDefiner(tx, "SELECT app.revoke_oauth_grant($1, $2, $3)", [
          params.grant_id,
          c.get("requestId"),
          auth.ipHmac(clientAddress),
        ]);
      }),
  });
  defineRoute(app, {
    method: "delete",
    path: "/api/me/connected-apps/clients/{client_id}",
    policy: "session",
    access: "user",
    cookieOnly: true,
    params: clientParams,
    handler: ({ c, params, clientAddress, inUserTx }) =>
      inUserTx(async (tx) => {
        const row = await callDefiner<{ ended: number }>(
          tx,
          "SELECT app.revoke_oauth_client_grants($1, $2, $3) AS ended",
          [params.client_id, c.get("requestId"), auth.ipHmac(clientAddress)],
        );
        if (row.ended === 0) throw new Refusal("not_found", "no such app");
      }),
  });
}

export function registerConnectedApps(app: App, auth: AuthService): void {
  registerDisplay(app, auth);
  registerList(app);
  registerRevoke(app, auth);
}
