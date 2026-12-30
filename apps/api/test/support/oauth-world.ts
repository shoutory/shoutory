import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import type { RouteRegister } from "../../src/http/define-route.js";
import { type Fixture, type FixtureOptions, ORIGIN, startFixture } from "../integration/auth/harness.js";
import { TABLE_SQL as EFFECTS_SQL } from "./idempotent-fixture-routes.js";
import { WS_TEMPLATE } from "./public-fixture-routes.js";
import { addWorkspaceMember, seedOrganization, seedWorkspace, signedUser } from "./tenancy.js";

export const ISSUER = `${ORIGIN}/api/auth`;
export const API = `${ORIGIN}/api/v1`;
export const MCP = `${ORIGIN}/mcp`;
export const CALLBACK = "https://client.example.test/callback";
export const READ = `${WS_TEMPLATE}/oauth-read`;
export const WRITE = `${WS_TEMPLATE}/oauth-write`;
export const MCP_READ = "/mcp/workspaces/{workspace_id}/fixture/oauth-read";
export const METADATA = (path: string) => `${ORIGIN}/.well-known/oauth-protected-resource${path}`;

const params = z.strictObject({ workspace_id: z.uuid() });
const item = z.object({ id: z.string(), title: z.string() });

// Routes of this suite, registered in the test app only: one read and one idempotent write on the API audience, and one
// read on the MCP audience (until the real MCP route exists).
export function oauthRoutes({ defineRoute }: RouteRegister): void {
  const view = { workspace: "workspace_id", permission: "posts.view" } as const;
  defineRoute({
    method: "get",
    path: READ,
    policy: "bearer",
    access: view,
    scope: "posts:read",
    params,
    publicApi: true,
    output: item,
    handler: () => ({ id: "read", title: "read" }),
  });
  defineRoute({
    method: "get",
    path: MCP_READ,
    policy: "bearer",
    access: view,
    scope: "posts:read",
    params,
    publicApi: true,
    output: item,
    handler: () => ({ id: "mcp-read", title: "read" }),
  });
  defineRoute({
    method: "post",
    path: WRITE,
    policy: "bearer",
    access: { workspace: "workspace_id", permission: "posts.edit" },
    scope: "posts:create",
    params,
    body: z.strictObject({ title: z.string().min(1).max(80) }),
    publicApi: true,
    idempotent: "store",
    status: 201,
    output: item,
    handler: async ({ tx, params: p, body }) => {
      const made = await tx.query<{ id: string }>(
        "INSERT INTO public.idem_effects (workspace_id, title) VALUES ($1, $2) RETURNING id",
        [p.workspace_id, body.title],
      );
      return { id: made.rows[0]?.id as string, title: body.title };
    },
  });
}

export type User = { id: string; cookie: string };
export interface OAuthWorld {
  fx: Fixture;
  org: string;
  wsA: string;
  wsB: string;
  other: string;
  owner: User;
  editor: User;
  viewer: User;
  foreign: User;
}

// An organization with two workspaces: the Owner is in both, the Editor in A, the Viewer in A as a viewer; a foreign
// organization has a workspace of its own.
export async function startOAuthWorld(
  now?: () => number,
  extra: Pick<FixtureOptions, "clientMetadataFetch" | "ai" | "storage"> = {},
): Promise<OAuthWorld> {
  const fx = await startFixture({ routes: oauthRoutes, ...(now ? { now } : {}), ...extra });
  await fx.admin((a) => a.query(EFFECTS_SQL));
  const [owner, editor, viewer, foreign] = (await Promise.all(
    ["oauth-owner", "oauth-editor", "oauth-viewer", "oauth-foreign"].map((label) => signedUser(fx, label)),
  )) as [User, User, User, User];
  const org = await seedOrganization(fx, owner.id);
  const wsA = await seedWorkspace(fx, org);
  const wsB = await seedWorkspace(fx, org);
  const other = await seedWorkspace(fx, await seedOrganization(fx, foreign.id));
  for (const ws of [wsA, wsB]) await addWorkspaceMember(fx, ws, owner.id, "owner");
  await addWorkspaceMember(fx, wsA, editor.id, "editor");
  await addWorkspaceMember(fx, wsA, viewer.id, "viewer");
  await addWorkspaceMember(fx, other, foreign.id, "owner");
  return { fx, org, wsA, wsB, other, owner, editor, viewer, foreign };
}

// The flow needs the running app alone, so a test with a world of its own can use it.
type Running = Pick<OAuthWorld, "fx">;

let clientNo = 0;
export interface ClientOptions {
  readonly redirectUris?: string[];
  readonly scopes?: string[];
  readonly applicationType?: "web" | "native";
  /** The first-party client has a fixed id, its own grant types and one resource. */
  readonly clientId?: string;
  readonly grantTypes?: string[];
  readonly resources?: string[];
}
// A client planted through the plugin's own adapter as client registration will leave it: public, `none`
// authentication, linked to the two resource URLs.
export async function seedClient(w: Running, o: ClientOptions = {}): Promise<string> {
  const clientId = o.clientId ?? `oauth-test-client-${++clientNo}`;
  const { adapter } = await w.fx.auth.library.$context;
  await adapter.create({
    model: "oauthClient",
    data: {
      clientId,
      name: `Test client ${clientNo}`,
      redirectUris: o.redirectUris ?? [CALLBACK],
      scopes: o.scopes ?? ["posts:read", "posts:create", "webhooks:manage", "offline_access"],
      tokenEndpointAuthMethod: "none",
      applicationType: o.applicationType ?? "web",
      grantTypes: o.grantTypes ?? ["authorization_code", "refresh_token"],
      responseTypes: ["code"],
      createdAt: new Date(),
      updatedAt: new Date(),
    },
  });
  // The administrator's command is the one writer of a manual client; the adapter leaves the column default.
  await w.fx.admin((a) =>
    a.query("UPDATE auth.oauth_client SET registration_kind = 'manual' WHERE client_id = $1", [clientId]),
  );
  for (const identifier of o.resources ?? [API, MCP]) {
    const known = await adapter.findOne({
      model: "oauthResource",
      where: [{ field: "identifier", value: identifier }],
    });
    if (!known) {
      await adapter.create({
        model: "oauthResource",
        data: { identifier, name: identifier, createdAt: new Date(), updatedAt: new Date() },
      });
    }
    await adapter.create({
      model: "oauthClientResource",
      data: { clientId, resourceId: identifier, createdAt: new Date() },
    });
  }
  return clientId;
}

const remote = (address: string) => ({ incoming: { socket: { remoteAddress: address } } });
let peerNo = 0;
export const raw = (
  w: Pick<OAuthWorld, "fx">,
  path: string,
  init: { method?: string; headers?: Record<string, string>; body?: string } = {},
): Promise<Response> =>
  Promise.resolve(
    w.fx.app.request(
      path,
      {
        method: init.method ?? "GET",
        headers: init.headers ?? {},
        ...(init.body ? { body: init.body } : {}),
      },
      remote(`198.51.100.${(++peerNo % 250) + 1}`),
    ),
  );

export const pkce = () => {
  const verifier = randomBytes(32).toString("base64url");
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
};

export interface AuthorizeOptions {
  clientId: string;
  redirectUri?: string;
  scope?: string;
  resource?: string | null;
  challenge?: string | null;
  method?: string;
}
export const authorizeQuery = (o: AuthorizeOptions): string => {
  const query = new URLSearchParams({
    response_type: "code",
    client_id: o.clientId,
    redirect_uri: o.redirectUri ?? CALLBACK,
    scope: o.scope ?? "posts:read",
    state: "state-oauth-test-1",
    code_challenge_method: o.method ?? "S256",
  });
  if (o.challenge !== null) query.set("code_challenge", o.challenge ?? pkce().challenge);
  if (o.resource !== null) query.set("resource", o.resource ?? API);
  return query.toString();
};
export const authorize = (w: Running, who: User | undefined, o: AuthorizeOptions): Promise<Response> =>
  raw(w, `/api/auth/oauth2/authorize?${authorizeQuery(o)}`, {
    headers: who ? { cookie: who.cookie } : {},
  });

export const SAME_ORIGIN = {
  origin: ORIGIN,
  "sec-fetch-site": "same-origin",
  "x-shoutory-client": "web",
  "content-type": "application/json",
};
export interface ConsentOptions {
  oauthQuery: string;
  accept?: boolean;
  workspaceIds?: string[];
  scope?: string;
  decide?: boolean | "omit";
  headers?: Record<string, string>;
  cookie?: string | undefined;
}
export const consent = (w: Running, o: ConsentOptions): Promise<Response> =>
  raw(w, "/api/auth/oauth2/consent", {
    method: "POST",
    headers: { ...SAME_ORIGIN, ...(o.cookie ? { cookie: o.cookie } : {}), ...o.headers },
    body: JSON.stringify({
      accept: o.accept ?? true,
      oauth_query: o.oauthQuery,
      ...(o.workspaceIds ? { workspace_ids: o.workspaceIds } : {}),
      ...(o.scope ? { scope: o.scope } : {}),
      ...decideField(o),
    }),
  });

// The screen has a box for the right to decide approvals; by default the helper ticks it whenever the app asked.
const decideField = (o: ConsentOptions) => {
  if (o.decide === "omit") return {};
  const asked = new URLSearchParams(o.oauthQuery).get("scope")?.split(" ").includes("approvals:decide");
  const decide = o.decide ?? (asked ? true : undefined);
  return decide === undefined ? {} : { decide_approvals: decide };
};

export const queryOf = (answer: Response): string =>
  new URL(answer.headers.get("location") ?? "", ORIGIN).search.slice(1);

export interface Issued {
  clientId: string;
  code: string;
  verifier: string;
  access: string;
  refresh: string;
  iss: string | null;
}
export const form = (body: Record<string, string>) => ({
  method: "POST",
  headers: { "content-type": "application/x-www-form-urlencoded" },
  body: new URLSearchParams(body).toString(),
});
export const tokenCall = async (w: Running, body: Record<string, string>) => {
  const answer = await raw(w, "/api/auth/oauth2/token", form(body));
  return { status: answer.status, body: (await answer.json()) as Record<string, unknown> };
};

export interface ApproveOptions {
  clientId: string;
  workspaceIds: string[];
  scope?: string;
  resource?: string;
}
// The whole front half of the flow for a signed-in member: authorize, consent for the named workspaces, and the code.
export async function approve(w: Running, who: User, o: ApproveOptions) {
  const { verifier, challenge } = pkce();
  const started = await authorize(w, who, {
    clientId: o.clientId,
    challenge,
    ...(o.scope ? { scope: o.scope } : {}),
    ...(o.resource ? { resource: o.resource } : {}),
  });
  const answer = await consent(w, {
    oauthQuery: queryOf(started),
    workspaceIds: o.workspaceIds,
    cookie: who.cookie,
  });
  const target = new URL(((await answer.json()) as { url?: string }).url ?? "", ORIGIN);
  return {
    verifier,
    answer,
    code: target.searchParams.get("code") ?? "",
    iss: target.searchParams.get("iss"),
  };
}
export const exchange = (
  w: Running,
  o: { clientId: string; code: string; verifier?: string; resource?: string },
) =>
  tokenCall(w, {
    grant_type: "authorization_code",
    client_id: o.clientId,
    code: o.code,
    redirect_uri: CALLBACK,
    resource: o.resource ?? API,
    ...(o.verifier ? { code_verifier: o.verifier } : {}),
  });
export const refreshWith = (w: OAuthWorld, o: { clientId: string; refresh: string; resource?: string }) =>
  tokenCall(w, {
    grant_type: "refresh_token",
    client_id: o.clientId,
    refresh_token: o.refresh,
    resource: o.resource ?? API,
  });

// A member's token for the named workspaces, end to end.
export async function issue(w: Running, who: User, o: ApproveOptions): Promise<Issued> {
  const approved = await approve(w, who, o);
  const issued = await exchange(w, {
    clientId: o.clientId,
    code: approved.code,
    verifier: approved.verifier,
    ...(o.resource ? { resource: o.resource } : {}),
  });
  return {
    clientId: o.clientId,
    code: approved.code,
    verifier: approved.verifier,
    access: String(issued.body.access_token),
    refresh: String(issued.body.refresh_token),
    iss: approved.iss,
  };
}

export const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
export const readAt = (w: OAuthWorld, token: string, workspace: string, template = READ) =>
  raw(w, template.replace("{workspace_id}", workspace), { headers: bearer(token) });
export const writeAt = (w: OAuthWorld, token: string, workspace: string, key: string, title = "one") =>
  raw(w, WRITE.replace("{workspace_id}", workspace), {
    method: "POST",
    headers: { ...bearer(token), "content-type": "application/json", "idempotency-key": key },
    body: JSON.stringify({ title }),
  });

export const effects = (w: OAuthWorld, title: string) =>
  w.fx.admin(
    async (a) =>
      (await a.query("SELECT count(*)::int AS n FROM public.idem_effects WHERE title = $1", [title])).rows[0]
        .n as number,
  );
export const grantRows = (w: OAuthWorld, clientId: string) =>
  w.fx.admin(
    async (a) =>
      (
        await a.query(
          `SELECT id, user_id, workspace_id, scopes, revoked_at FROM app.oauth_workspace_grants
            WHERE client_id = $1 ORDER BY workspace_id`,
          [clientId],
        )
      ).rows as {
        id: string;
        user_id: string;
        workspace_id: string;
        scopes: string[];
        revoked_at: Date | null;
      }[],
  );
