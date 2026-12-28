import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { auditRows, clientRow, clientRows, type Peer, peerOf } from "../../support/cimd-world.js";
import { VSCODE_ALL_GRANTS, VSCODE_REGISTRATION } from "../../support/client-documents.js";
import { authorize, type OAuthWorld, raw, startOAuthWorld } from "../../support/oauth-world.js";

const CANARY = "canary-dcr-body-text-1";
const NATIVE = {
  client_name: "Fixture DCR app",
  redirect_uris: ["http://127.0.0.1:33418/callback"],
  application_type: "native",
  token_endpoint_auth_method: "none",
  grant_types: ["authorization_code", "refresh_token"],
  response_types: ["code"],
};

let w: OAuthWorld;
beforeAll(async () => {
  w = await startOAuthWorld();
}, 90_000);
afterAll(() => w.fx.close());

let peerNo = 0;
const register = (body: unknown, peer?: Peer, text?: string) =>
  w.fx.app.request(
    "/api/auth/oauth2/register",
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: text ?? JSON.stringify(body),
    },
    peer ?? peerOf((++peerNo % 200) + 1),
  );
const clientIdOf = async (answer: Response) =>
  ((await answer.clone().json()) as { client_id?: string }).client_id;

// Every refusal below is read next to a registration that works, so a missing route cannot pass for a refusal.
const worked = async () => {
  const answer = await register(NATIVE);
  expect(answer.status).toBe(201);
  return answer;
};

describe("registering a client without a session", () => {
  it("answers 201 with a public client, no secret, and stores it as a DCR client that reads nothing", async () => {
    const answer = await worked();
    const body = (await answer.json()) as Record<string, unknown>;
    const id = body.client_id as string;
    expect(Object.keys(body)).not.toContain("client_secret");
    expect(Object.keys(body)).not.toContain("client_secret_expires_at");
    expect(body.token_endpoint_auth_method).toBe("none");
    const row = await clientRow(w, id);
    expect([row?.registration_kind, row?.client_secret]).toEqual(["dcr", null]);
    const grants = await w.fx.admin(
      async (a) =>
        (
          await a.query("SELECT count(*)::int AS n FROM app.oauth_workspace_grants WHERE client_id = $1", [
            id,
          ])
        ).rows[0].n as number,
    );
    const asBearer = await raw(w, "/api/v1/workspaces", { headers: { authorization: `Bearer ${id}` } });
    expect([grants, asBearer.status]).toEqual([0, 401]);
  });

  it("turns an omitted authentication method, grant types and response types into the public defaults", async () => {
    const answer = await register({
      ...NATIVE,
      token_endpoint_auth_method: undefined,
      grant_types: undefined,
      response_types: undefined,
    });
    expect(answer.status).toBe(201);
    const body = (await answer.json()) as Record<string, unknown>;
    expect(body).toMatchObject({
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    });
    expect(Object.keys(body)).not.toContain("client_secret");
    expect((await clientRow(w, body.client_id as string))?.client_secret).toBeNull();
  });
});

describe("a registration that says more than we read", () => {
  it("ignores a field it does not know", async () => {
    const answer = await register({ ...NATIVE, made_up_key: CANARY });
    expect(answer.status).toBe(201);
    expect(await answer.clone().text()).not.toContain(CANARY);
    const row = await clientRow(w, (await clientIdOf(answer)) as string);
    expect(JSON.stringify(row)).not.toContain(CANARY);
  });

  it.each([
    ["the grants VS Code names for this server", ["authorization_code", "refresh_token"]],
    ["all the grants VS Code knows", VSCODE_ALL_GRANTS],
  ])("registers VS Code with %s and answers what it registered", async (_name, grant_types) => {
    const answer = await register({ ...VSCODE_REGISTRATION, grant_types });
    expect(answer.status).toBe(201);
    const body = (await answer.json()) as { client_id: string; grant_types: string[] };
    const registered = ["authorization_code", "refresh_token"];
    expect(body.grant_types).toEqual(registered);
    expect((await clientRow(w, body.client_id))?.grant_types).toEqual(registered);
  });
});

describe("a registration that is refused", () => {
  it.each([
    ["client_secret_basic", { token_endpoint_auth_method: "client_secret_basic" }],
    ["client_secret_post", { token_endpoint_auth_method: "client_secret_post" }],
    ["private_key_jwt", { token_endpoint_auth_method: "private_key_jwt" }],
    ["skip_consent", { skip_consent: true }],
    ["a software statement", { software_statement: "statement-sample-1" }],
    ["a jwks_uri", { jwks_uri: "https://claude.ai/keys" }],
    ["an inline jwks", { jwks: { keys: [] } }],
    ["a client_secret", { client_secret: CANARY }],
    ["a client_secret_expires_at", { client_secret_expires_at: 0 }],
    ["a registration access token", { registration_access_token: CANARY }],
    ["a registration client address", { registration_client_uri: "https://claude.ai/registration" }],
    ["a scope outside the catalog", { scope: "admin:everything" }],
    ["the client_credentials grant", { grant_types: ["client_credentials"] }],
    ["the refresh grant alone", { grant_types: ["refresh_token"] }],
    [
      "a redirect on an unlisted host",
      { application_type: "web", redirect_uris: ["https://evil.example.test/cb"] },
    ],
    ["a private-use scheme", { redirect_uris: ["myapp://cb"] }],
    ["a cursor scheme on another path", { redirect_uris: ["cursor://anysphere.cursor-mcp/other"] }],
    ["a claude scheme on another path", { redirect_uris: ["claude://claude.ai/mcp-auth-callback/other"] }],
    [
      "a staging host of a listed client",
      {
        application_type: "web",
        redirect_uris: ["https://staging.perplexity.ai/rest/connections/oauth_callback"],
      },
    ],
    [
      "a lookalike of a listed host",
      {
        application_type: "web",
        redirect_uris: ["https://claude.com.evil.example.test/api/mcp/auth_callback"],
      },
    ],
    ["a javascript redirect", { redirect_uris: ["javascript:alert(1)"] }],
    ["a data redirect", { redirect_uris: ["data:text/html,x"] }],
    ["a file redirect", { redirect_uris: ["file:///etc/passwd"] }],
    ["a fragment", { redirect_uris: ["http://127.0.0.1:33418/callback#x"] }],
    ["plain http off the loopback", { redirect_uris: ["http://example.test/cb"] }],
    ["a loopback redirect for a web client", { application_type: "web" }],
    ["a loopback redirect with no application type", { application_type: undefined }],
    ["an https loopback redirect", { redirect_uris: ["https://127.0.0.1/cb"] }],
  ])("refuses %s, writes no client and echoes nothing", async (_name, over) => {
    await worked();
    const before = await clientRows(w);
    const answer = await register({ ...NATIVE, ...over });
    const body = await answer.text();
    expect(answer.status).toBe(400);
    expect(JSON.parse(body)).toMatchObject({
      error: expect.stringMatching(/^invalid_(client_metadata|redirect_uri)$/),
    });
    expect(body).not.toContain(CANARY);
    expect(body).not.toContain("client_secret");
    expect(await clientRows(w)).toBe(before);
  });
});

describe("the callbacks and the size of a registration", () => {
  it.each([
    ["Claude's callback", "https://claude.ai/api/mcp/auth_callback", "web"],
    ["a ChatGPT per-callback address", "https://chatgpt.com/connector/oauth/abc_DEF-123", "web"],
    ["the ChatGPT stable address", "https://chatgpt.com/connector_platform_oauth_redirect", "web"],
    ["vscode.dev", "https://vscode.dev/redirect", "web"],
    ["Cursor on cursor.com", "https://www.cursor.com/agents/mcp/oauth/callback", "web"],
    ["Claude on claude.com", "https://claude.com/api/mcp/auth_callback", "web"],
    ["Perplexity", "https://www.perplexity.ai/rest/connections/oauth_callback", "web"],
    ["the Gemini app", "https://oauth-redirect.googleusercontent.com/r/abc-1", "web"],
    ["Cursor's private-use callback", "cursor://anysphere.cursor-mcp/oauth/callback", "native"],
    ["Claude's private-use callback", "claude://claude.ai/mcp-auth-callback/sdk", "native"],
    ["localhost on a random port", "http://localhost:51004/oauth/callback", "native"],
    ["the IPv6 loopback", "http://[::1]:5000/callback", "native"],
  ])("accepts %s", async (_name, redirect, application_type) => {
    const answer = await register({ ...NATIVE, application_type, redirect_uris: [redirect] });
    expect(answer.status).toBe(201);
  });

  it.each([
    ["a body over 8 KiB", () => JSON.stringify({ ...NATIVE, note: "x".repeat(9000) }), 413],
    ["a body that is not JSON", () => "{not json", 400],
    ["a form body", () => "client_name=x", 415],
  ])("refuses %s before any client is written", async (name, make, status) => {
    await worked();
    const before = await clientRows(w);
    const answer = await w.fx.app.request(
      "/api/auth/oauth2/register",
      {
        method: "POST",
        headers: {
          "content-type": name === "a form body" ? "application/x-www-form-urlencoded" : "application/json",
        },
        body: make(),
      },
      peerOf(210),
    );
    expect(answer.status).toBe(status);
    expect(await clientRows(w)).toBe(before);
  });
});

describe("a registered loopback callback at the authorization request", () => {
  const consentPage = (answer: Response) =>
    answer.status === 302 &&
    new URL(answer.headers.get("location") ?? "/", "https://app.example.test").pathname === "/oauth/consent";

  it("varies only the port: another path, another host spelling or a fragment gets the error page", async () => {
    const made = await register({ ...NATIVE, scope: "posts:read" });
    expect(made.status).toBe(201);
    const id = (await clientIdOf(made)) as string;
    const asked = async (redirectUri: string) =>
      consentPage(await authorize(w, w.owner, { clientId: id, redirectUri }));
    expect(await asked("http://127.0.0.1:55555/callback")).toBe(true);
    for (const uri of [
      "http://127.0.0.1:55555/other",
      "http://127.0.0.1:55555/callback?x=1",
      "http://localhost:55555/callback",
      "http://[::1]:55555/callback",
      "http://127.0.0.1:55555/callback#x",
      "https://127.0.0.1:55555/callback",
    ]) {
      expect(await asked(uri)).toBe(false);
    }
  });
});

describe("the audit of a registration", () => {
  it("records a client with its id and kind, and a refusal with its kind and error and no word of the request", async () => {
    const id = (await clientIdOf(await worked())) as string;
    const registered = (await auditRows(w, "oauth.client_registered")).find((row) => row.actor_ref === id);
    expect(registered).toMatchObject({ metadata: { kind: "dcr" }, has_ip: true });
    const before = (await auditRows(w, "oauth.client_refused")).length;
    expect((await register({ ...NATIVE, client_secret: CANARY })).status).toBe(400);
    const refused = await auditRows(w, "oauth.client_refused");
    expect(refused).toHaveLength(before + 1);
    expect(refused.at(-1)).toMatchObject({
      metadata: { kind: "dcr", reason: "invalid_client_metadata" },
      has_ip: true,
    });
    expect(JSON.stringify(refused.at(-1))).not.toContain(CANARY);
  });
});

describe("a registration whose audit write fails", () => {
  const WRITER = "app.audit_insert_instance(text, text, text, text, bytea, jsonb)";
  afterEach(() => w.fx.admin((a) => a.query(`GRANT EXECUTE ON FUNCTION ${WRITER} TO shoutory_auth`)));

  it("answers 503 and leaves the client it created with no grant", async () => {
    const before = await clientRows(w);
    await w.fx.admin((a) => a.query(`REVOKE EXECUTE ON FUNCTION ${WRITER} FROM shoutory_auth`));
    const answer = await register(NATIVE);
    expect(answer.status).toBe(503);
    expect(await clientRows(w)).toBe(before + 1);
    const grants = await w.fx.admin(
      async (a) =>
        (
          await a.query(
            `SELECT count(*)::int AS n FROM app.oauth_workspace_grants g
               WHERE g.client_id = (SELECT client_id FROM auth.oauth_client ORDER BY created_at DESC LIMIT 1)`,
          )
        ).rows[0].n as number,
    );
    expect(grants).toBe(0);
  });
});

describe("what a registered client says about itself", () => {
  it("is stored cleaned, never answered as verified and never lends its host from the document", async () => {
    const dirty = `${String.fromCharCode(0x202e)}evil\u0007${"x".repeat(150)}`;
    const answer = await register({
      ...NATIVE,
      application_type: "web",
      redirect_uris: ["https://claude.ai/api/mcp/auth_callback"],
      client_name: dirty,
      client_uri: "https://trusted-brand.example.test/",
    });
    expect(answer.status).toBe(201);
    const id = (await clientIdOf(answer)) as string;
    const row = await clientRow(w, id);
    const unwanted = new RegExp(`[${"\\u0000-\\u001f\\u202A-\\u202E\\u2066-\\u2069"}]`);
    expect(row?.name).not.toMatch(unwanted);
    expect((row?.name ?? "").length).toBeLessThanOrEqual(100);
    const shown = await w.fx.request(`/api/oauth/client-display?client_id=${encodeURIComponent(id)}`, {
      headers: { cookie: w.owner.cookie },
    });
    const body = ((await shown.json()) as { data: { verified: boolean; publisher_host: string | null } })
      .data;
    expect(body.verified).toBe(false);
    expect(body.publisher_host).not.toBe("trusted-brand.example.test");
  });
});
