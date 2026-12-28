import { APP_SCOPES } from "@shoutory/core/authz/scopes";
import { z } from "zod";
import type { AuthService } from "../../auth/auth.js";
import { LOOPBACK_HOSTS } from "../../auth/oauth-provider/callbacks.js";
import { grantableOf } from "../../auth/oauth-provider/provider.js";
import { callDefiner, callDefinerRows } from "../../errors/definer-refusal.js";
import { Refusal } from "../../errors/refusal.js";
import { type App, defineRoute } from "../../http/define-route.js";
import { pageQuery } from "../../http/input.js";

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
  registration_kind: string;
  first_redirect: string | null;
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
  registration_kind: string;
  first_redirect: string | null;
  delete_not_live: boolean;
};

function hostOf(address: string | null, schemes: readonly string[]): string | null {
  if (address === null) return null;
  try {
    const url = new URL(address);
    return schemes.includes(url.protocol) ? url.hostname : null;
  } catch {
    return null;
  }
}

// What a person is shown to tell apps apart comes only from what Shoutory itself saw: a document client's host is the
// address of its document, a registered app's is the host of its callback, and only an operator's client has its own address.
function identityOf(
  row: { registration_kind: string; first_redirect: string | null },
  client: string,
  uri: string | null,
) {
  return {
    registration_kind: row.registration_kind,
    publisher_host:
      row.registration_kind === "cimd"
        ? hostOf(client, ["https:"])
        : hostOf(row.registration_kind === "manual" ? uri : null, ["https:", "http:"]),
    redirect_host: hostOf(row.first_redirect, ["https:", "http:", "cursor:"]),
  };
}

// A loopback address and any scheme but the web's open a program on the person's own computer.
function returnsTo(address: string | null) {
  const url = address === null ? null : URL.parse(address);
  if (url === null) return { redirect_host: null, redirect_local: false };
  const web = url.protocol === "https:" || url.protocol === "http:";
  return {
    redirect_host: url.hostname === "" ? null : url.hostname,
    redirect_local: !web || LOOPBACK_HOSTS.has(url.hostname),
  };
}

// An app may register several addresses, so the one shown is the one this signed request names. It is shown only when the
// signature holds and the request is this app's; with no request the first registered address stands.
function requestedAddress(
  row: DisplayRow,
  clientId: string,
  oauthQuery: string | undefined,
  signed: boolean,
): string | null {
  if (oauthQuery === undefined) return row.first_redirect;
  const request = new URLSearchParams(oauthQuery);
  return signed && request.get("client_id") === clientId ? request.get("redirect_uri") : null;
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
      const found = await inUserTx(async (tx) => ({
        rows: await callDefinerRows<DisplayRow>(tx, "SELECT * FROM app.oauth_client_display($1)", [
          query.client_id,
        ]),
        // The caller's own live grants of the app: what a new approval reaches as well.
        reached: await callDefinerRows(tx, "SELECT * FROM app.oauth_client_reach($1)", [query.client_id]),
      }));
      const row = found.rows[0];
      if (row === undefined) throw new Refusal("not_found", "no such app");
      const scopes = query.oauth_query === undefined ? null : await auth.signedScopes(query.oauth_query);
      c.header("Cache-Control", "no-store");
      return c.json(
        {
          data: {
            client_id: query.client_id,
            name: row.name,
            ...identityOf(row, query.client_id, row.uri),
            ...returnsTo(requestedAddress(row, query.client_id, query.oauth_query, scopes !== null)),
            verified: row.verified,
            scopes,
            reached: found.reached,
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
      ...identityOf(row, row.client_id, row.client_uri),
      verified: row.verified,
      grants: [],
    };
    group.grants.push({
      id: row.grant_id,
      workspace_id: row.workspace_id,
      workspace_name: row.workspace_name,
      user_id: row.user_id,
      user_name: row.user_name,
      scopes: grantableOf(row.scopes),
      delete_not_live: row.delete_not_live,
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

// Every scope a person may tick, and offline_access, which the database keeps as the grant had it.
const scopeSet = z.array(z.enum([...APP_SCOPES, "offline_access"])).max(APP_SCOPES.length + 1);
const scopeChange = z.strictObject({ scopes: scopeSet.min(1), previous_scopes: scopeSet });

function registerScopeChange(app: App, auth: AuthService): void {
  defineRoute(app, {
    method: "patch",
    path: "/api/me/connected-apps/grants/{grant_id}",
    policy: "session",
    access: "user",
    cookieOnly: true,
    params: grantParams,
    body: scopeChange,
    handler: ({ c, params, body, clientAddress, inUserTx }) =>
      inUserTx(async (tx) => {
        const row = await callDefiner<{ scopes: string[] }>(
          tx,
          "SELECT app.oauth_grant_scopes_set($1, $2, $3, $4, $5) AS scopes",
          [
            params.grant_id,
            body.scopes,
            body.previous_scopes,
            c.get("requestId"),
            auth.ipHmac(clientAddress),
          ],
        );
        return { scopes: row.scopes };
      }),
  });
}

export function registerConnectedApps(app: App, auth: AuthService): void {
  registerDisplay(app, auth);
  registerList(app);
  registerScopeChange(app, auth);
  registerRevoke(app, auth);
}
