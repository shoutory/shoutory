import { APP_SCOPES } from "@shoutory/core/authz/scopes";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  API,
  approve,
  authorize,
  form,
  ISSUER,
  MCP,
  type OAuthWorld,
  raw,
  seedClient,
  startOAuthWorld,
} from "../../support/oauth-world.js";

let w: OAuthWorld;
let clientId: string;
beforeAll(async () => {
  w = await startOAuthWorld();
  clientId = await seedClient(w);
}, 90_000);
afterAll(() => w.fx.close());

describe("the metadata documents", () => {
  it.each([
    ["the API", "/.well-known/oauth-protected-resource/api/v1", API],
    ["the MCP server", "/.well-known/oauth-protected-resource/mcp", MCP],
  ])("%s names itself, the one authorization server and the scopes", async (_name, path, resource) => {
    const answer = await raw(w, path);
    expect(answer.status).toBe(200);
    expect(await answer.json()).toEqual({
      resource,
      authorization_servers: [ISSUER],
      scopes_supported: APP_SCOPES.filter((scope) => scope !== "posts:delete"),
      bearer_methods_supported: ["header"],
    });
  });
});

describe("the authorization server document", () => {
  it.each([
    ["issuer path", "/.well-known/oauth-authorization-server/api/auth"],
    ["library path", "/api/auth/.well-known/oauth-authorization-server"],
  ])(
    "tells a client that registers itself where to register and that documents are read (%s)",
    async (_n, path) => {
      const answer = await raw(w, path);
      expect(answer.status).toBe(200);
      const metadata = (await answer.json()) as Record<string, unknown>;
      expect([metadata.registration_endpoint, metadata.client_id_metadata_document_supported]).toEqual([
        `${ISSUER}/oauth2/register`,
        true,
      ]);
      expect(metadata.device_authorization_endpoint).toBe(`${ISSUER}/device/code`);
    },
  );

  it("advertises none alone for a token and a revocation, and no introspection", async () => {
    const answer = await raw(w, "/.well-known/oauth-authorization-server/api/auth");
    const metadata = (await answer.json()) as Record<string, unknown>;
    expect([
      metadata.token_endpoint_auth_methods_supported,
      metadata.revocation_endpoint_auth_methods_supported,
      Object.keys(metadata).filter((key) => key.startsWith("introspection")),
    ]).toEqual([["none"], ["none"], []]);
  });
});

describe("the authorization request and its answer", () => {
  it.each([
    ["no resource", null],
    ["another origin", "https://evil.example.test/api/v1"],
    ["a trailing slash", `${API}/`],
    ["a path under the audience", `${API}/workspaces`],
  ])("%s is refused and shows no consent", async (_name, resource) => {
    const answer = await authorize(w, w.owner, { clientId, resource });
    expect([answer.status, answer.headers.get("location")]).toEqual([302, "/oauth/error"]);
  });

  it("the code comes back with the issuer", async () => {
    const approved = await approve(w, w.owner, { clientId, workspaceIds: [w.wsA] });
    expect([approved.code === "", approved.iss]).toEqual([false, ISSUER]);
  });
});

describe("the token endpoint", () => {
  const peer = { incoming: { socket: { remoteAddress: "198.51.100.201" } } };
  const post = (init: RequestInit) => w.fx.app.request("/api/auth/oauth2/token", init, peer);

  it.each([
    ["a JSON body", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }, 415],
    ["a body over the limit", { ...form({ grant_type: "x".repeat(9000) }) }, 413],
  ])("refuses %s", async (_name, init, status) => {
    expect((await post(init)).status).toBe(status);
  });

  it("a cookie sent with the request is not read, and the answer is never cached", async () => {
    const answer = await post({
      ...form({ grant_type: "authorization_code", client_id: clientId }),
      headers: { "content-type": "application/x-www-form-urlencoded", cookie: w.owner.cookie },
    });
    expect([answer.status, answer.headers.get("cache-control"), answer.headers.get("set-cookie")]).toEqual([
      400,
      "no-store",
      null,
    ]);
  });

  it("answers 429 to an address that spends its bucket", async () => {
    const own = { incoming: { socket: { remoteAddress: "198.51.100.202" } } };
    const statuses: number[] = [];
    let last: Response | undefined;
    for (let i = 0; i < 61; i++) {
      last = await w.fx.app.request("/api/auth/oauth2/token", form({ grant_type: "bad" }), own);
      statuses.push(last.status);
    }
    expect(statuses.slice(0, 60).every((s) => s === 400)).toBe(true);
    expect(statuses[60]).toBe(429);
    expect(Number(last?.headers.get("retry-after"))).toBeGreaterThan(0);
  });
});
