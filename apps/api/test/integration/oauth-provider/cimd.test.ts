import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  auditRows,
  authorizeUrl,
  clientRow,
  connectionsMadeBy,
  control,
  type Doc,
  documentOf,
  freshClientId,
  jsonAnswer,
  LOOPBACK,
  type Origin,
  reachedConsent,
  realEgress,
  Scripted,
  type Served,
  startOrigin,
  textOf,
} from "../../support/cimd-world.js";
import { CHATGPT_DOCUMENT, VSCODE_DOCUMENT } from "../../support/client-documents.js";
import {
  API,
  consent,
  type OAuthWorld,
  pkce,
  queryOf,
  startOAuthWorld,
  tokenCall,
} from "../../support/oauth-world.js";

const VSCODE = "https://vscode.dev/redirect";
const CLAUDE_ID = "https://claude.ai/oauth/mcp-oauth-client-metadata";
const CLAUDE_CALLBACK = "https://claude.ai/api/mcp/auth_callback";
const CANARY = "canary-cimd-document-text-1";

const scripted = new Scripted();
const real = realEgress({
  "private-name.example.test": ["10.0.0.5"],
  "loopback-name.example.test": ["127.0.0.1"],
  "metadata-name.example.test": ["169.254.169.254"],
  "mapped-name.example.test": ["::ffff:10.0.0.5"],
  "mixed-name.example.test": ["203.0.113.10", "10.0.0.5"],
  "port-name.example.test": ["203.0.113.10"],
});
let origin: Origin;
let w: OAuthWorld;
let proven: () => Promise<void>;

const router = async (request: { url: string }) => {
  if (scripted.served.has(request.url)) return scripted.fetch(request);
  if (new URL(request.url).hostname.startsWith("origin-")) return origin.fetch(request as never);
  return real(request as never);
};

beforeAll(async () => {
  origin = await startOrigin({
    "/moved": (_r, response) => void response.writeHead(302, { location: "/target.json" }).end(),
    "/target.json": () => undefined,
    "/endless": (_r, response, self) => {
      response.writeHead(200, { "content-type": "application/json" });
      const timer = setInterval(() => {
        const chunk = "x".repeat(1024);
        self.written.bytes += chunk.length;
        response.write(chunk);
      }, 2);
      response.on("close", () => clearInterval(timer));
    },
    "/hang": () => undefined,
  });
  w = await startOAuthWorld(undefined, { clientMetadataFetch: router as never });
  proven = control(w, scripted);
}, 90_000);
beforeEach(async () => {
  await w.fx.admin((a) =>
    a.query(
      `DELETE FROM app.rate_buckets
       WHERE scope IN ('cimd_fetch_host', 'cimd_fetch_global', 'oauth_authorize_user')`,
    ),
  );
});
afterAll(async () => {
  await origin.close();
  await w.fx.close();
});

const consentFor = async (id: string, redirect = LOOPBACK) =>
  reachedConsent(await authorizeUrl(w, w.owner.cookie, id, { redirect }));

describe("a client_id that is an HTTPS URL", () => {
  it("is fetched, validated and completes authorization code with PKCE", async () => {
    const id = freshClientId();
    scripted.put(id, jsonAnswer(documentOf(id)));
    const { verifier, challenge } = pkce();
    const started = await authorizeUrl(w, w.owner.cookie, id, { challenge });
    expect(reachedConsent(started)).toBe(true);
    const answer = await consent(w, {
      oauthQuery: queryOf(started),
      workspaceIds: [w.wsA],
      cookie: w.owner.cookie,
    });
    const target = new URL(((await answer.json()) as { url?: string }).url ?? "", "https://app.example.test");
    const issued = await tokenCall(w, {
      grant_type: "authorization_code",
      client_id: id,
      code: target.searchParams.get("code") ?? "",
      redirect_uri: LOOPBACK,
      resource: API,
      code_verifier: verifier,
    });
    expect([issued.status, typeof issued.body.access_token]).toEqual([200, "string"]);
  });

  it.each([
    ["a private literal address", "https://10.0.0.5/oauth/client.json"],
    ["a loopback literal address", "https://127.0.0.1/oauth/client.json"],
    ["the metadata address", "https://169.254.169.254/oauth/client.json"],
    ["an IPv6 loopback", "https://[::1]/oauth/client.json"],
    ["an IPv4-mapped IPv6 address", "https://[::ffff:10.0.0.5]/oauth/client.json"],
    ["a name resolving to a private address", "https://private-name.example.test/oauth/client.json"],
    ["a name resolving to loopback", "https://loopback-name.example.test/oauth/client.json"],
    ["a name resolving to the metadata address", "https://metadata-name.example.test/oauth/client.json"],
    ["a name resolving to a mapped private address", "https://mapped-name.example.test/oauth/client.json"],
    ["a name with one public and one private answer", "https://mixed-name.example.test/oauth/client.json"],
    ["plain http", "http://port-name.example.test/oauth/client.json"],
    ["a port other than 443", "https://port-name.example.test:8443/oauth/client.json"],
    ["credentials in the address", "https://user:pw@port-name.example.test/oauth/client.json"],
    ["a fragment", "https://port-name.example.test/oauth/client.json#x"],
  ])("is refused, with no connection made, for %s", async (_name, id) => {
    await proven();
    let reached = true;
    const made = await connectionsMadeBy(async () => {
      reached = await consentFor(id);
    });
    expect([reached, made]).toEqual([false, 0]);
  });
});

describe("a metadata server that misbehaves", () => {
  it("is refused when the answer is a redirect and the target is never fetched", async () => {
    await proven();
    const id = "https://origin-redirect.example.test/moved";
    expect(await consentFor(id)).toBe(false);
    expect(origin.hits).toContain("/moved");
    expect(origin.hits).not.toContain("/target.json");
  });

  it("is refused when the body never ends, the read stops at the cap and nothing is cached", async () => {
    await proven();
    const id = "https://origin-endless.example.test/endless";
    expect(await consentFor(id)).toBe(false);
    const sent = origin.written.bytes;
    expect(sent).toBeLessThan(5120 + 128 * 1024);
    expect(await consentFor(id)).toBe(false);
    expect(origin.hits.filter((hit) => hit === "/endless")).toHaveLength(2);
  });

  it("is refused when the host never answers, within the time the clients allow", async () => {
    await proven();
    const started = Date.now();
    expect(await consentFor("https://origin-hang.example.test/hang")).toBe(false);
    expect(Date.now() - started).toBeLessThan(10_000);
  }, 20_000);
});

const cases: [string, (id: string) => Served][] = [
  ["a client_id differing from its address", (id) => jsonAnswer(documentOf(`${id}x`))],
  [
    "a client_id spelled with the default port",
    (id) => jsonAnswer(documentOf(id.replace(".example.test/", ".example.test:443/"))),
  ],
  ["a client_secret", (id) => jsonAnswer(documentOf(id, { client_secret: CANARY }))],
  ["a client_secret_expires_at", (id) => jsonAnswer(documentOf(id, { client_secret_expires_at: 0 }))],
  ["an inline jwks", (id) => jsonAnswer(documentOf(id, { jwks: { keys: [] } }))],
  [
    "private_key_jwt with no offer of none",
    (id) =>
      jsonAnswer(
        documentOf(id, {
          token_endpoint_auth_method: "private_key_jwt",
          token_endpoint_auth_methods_supported: ["private_key_jwt"],
          jwks_uri: `${id}/keys`,
        }),
      ),
  ],
  [
    "a secret beside an offer of none",
    (id) =>
      jsonAnswer(
        documentOf(id, {
          token_endpoint_auth_method: "private_key_jwt",
          token_endpoint_auth_methods_supported: ["none", "private_key_jwt"],
          client_secret: CANARY,
        }),
      ),
  ],
  ["no authorization_code grant", (id) => jsonAnswer(documentOf(id, { grant_types: ["refresh_token"] }))],
  [
    "client_secret_basic",
    (id) => jsonAnswer(documentOf(id, { token_endpoint_auth_method: "client_secret_basic" })),
  ],
  [
    "client_secret_post",
    (id) => jsonAnswer(documentOf(id, { token_endpoint_auth_method: "client_secret_post" })),
  ],
  [
    "private_key_jwt",
    (id) => jsonAnswer(documentOf(id, { token_endpoint_auth_method: "private_key_jwt", jwks: { keys: [] } })),
  ],
  [
    "a redirect on an unlisted host",
    (id) => jsonAnswer(documentOf(id, { redirect_uris: ["https://evil.example.test/cb"] })),
  ],
  ["a private-use scheme", (id) => jsonAnswer(documentOf(id, { redirect_uris: ["myapp://cb"] }))],
  [
    "Cursor's scheme on another path",
    (id) => jsonAnswer(documentOf(id, { redirect_uris: ["cursor://anysphere.cursor-mcp/other"] })),
  ],
  [
    "plain http off the loopback",
    (id) => jsonAnswer(documentOf(id, { redirect_uris: ["http://example.test/cb"] })),
  ],
  ["a javascript redirect", (id) => jsonAnswer(documentOf(id, { redirect_uris: ["javascript:alert(1)"] }))],
  [
    "a loopback redirect with a fragment",
    (id) => jsonAnswer(documentOf(id, { redirect_uris: [`${LOOPBACK}#x`] })),
  ],
  [
    "a different loopback host spelling",
    (id) => jsonAnswer(documentOf(id, { redirect_uris: ["http://127.0.0.2/callback"] })),
  ],
  ["a body that is not JSON", () => ({ headers: { "content-type": "application/json" }, body: "<html>" })],
  [
    "a content type that is not JSON",
    (id) => ({ headers: { "content-type": "text/html" }, body: JSON.stringify(documentOf(id)) }),
  ],
  ["an answer other than 200", (id) => ({ ...jsonAnswer(documentOf(id)), status: 500 })],
];

describe("the metadata document", () => {
  it.each(cases)("is refused with %s", async (_name, make) => {
    await proven();
    const id = freshClientId();
    scripted.put(id, make(id));
    expect(await consentFor(id)).toBe(false);
    expect(await clientRow(w, id)).toBeUndefined();
  });
});

describe("the redirects of a metadata document", () => {
  it("is refused when its redirect is in the table but not on the origin of the client_id", async () => {
    await proven();
    const id = "https://claude.ai/oauth/origin-mismatch.json";
    const redirect = "https://chatgpt.com/connector_platform_oauth_redirect";
    scripted.put(id, jsonAnswer(documentOf(id, { redirect_uris: [redirect] })));
    expect(await consentFor(id, redirect)).toBe(false);
  });

  it.each([
    ["a listed redirect on the origin of the client_id", CLAUDE_ID, CLAUDE_CALLBACK],
    ["a loopback redirect on another origin", freshClientId(), LOOPBACK],
    ["a loopback redirect with a port", freshClientId(), "http://127.0.0.1:33418/"],
    ["localhost on any port", freshClientId(), "http://localhost:3118/callback"],
    ["vscode.dev on another origin", freshClientId(), VSCODE],
    [
      "claude.com on its own origin",
      "https://claude.com/oauth/mcp-client.json",
      "https://claude.com/api/mcp/auth_callback",
    ],
    [
      "Cursor's private-use callback on another origin",
      freshClientId(),
      "cursor://anysphere.cursor-mcp/oauth/callback",
    ],
    [
      "Claude's private-use callback on another origin",
      freshClientId(),
      "claude://claude.ai/mcp-auth-callback/sdk",
    ],
  ])("is accepted with %s, and only when the document lists it", async (_name, id, redirect) => {
    scripted.put(id, jsonAnswer(documentOf(id, { redirect_uris: [redirect] })));
    expect(await consentFor(id, redirect)).toBe(true);
    const other = freshClientId();
    scripted.put(other, jsonAnswer(documentOf(other, { redirect_uris: [redirect] })));
    expect(await consentFor(other, "https://claude.ai/api/mcp/other")).toBe(false);
  });
});

describe("the documents real clients publish", () => {
  it.each([
    ["VS Code's", VSCODE_DOCUMENT, VSCODE],
    ["ChatGPT's", CHATGPT_DOCUMENT, "https://chatgpt.com/connector_platform_oauth_redirect"],
  ])("accepts %s as a public client with the grants we support", async (_name, document, redirect) => {
    const id = document.client_id;
    scripted.put(id, jsonAnswer(document));
    expect(await consentFor(id, redirect)).toBe(true);
    const row = await clientRow(w, id);
    expect([row?.token_endpoint_auth_method, row?.grant_types, row?.client_secret]).toEqual([
      "none",
      ["authorization_code", "refresh_token"],
      null,
    ]);
  });

  it("ignores a jwks_uri and never fetches it", async () => {
    const id = freshClientId();
    scripted.put(id, jsonAnswer(documentOf(id, { jwks_uri: `${id}/keys` })));
    expect(await consentFor(id)).toBe(true);
    expect(scripted.callsTo(`${id}/keys`)).toBe(0);
  });
});

describe("a document client that was purged", () => {
  it("is fetched and created again on its next authorize, and the person sees the consent page with no extra step", async () => {
    const id = freshClientId();
    scripted.put(id, jsonAnswer(documentOf(id)));
    expect(await consentFor(id)).toBe(true);
    expect((await clientRow(w, id))?.registration_kind).toBe("cimd");
    await w.fx.admin((a) => a.query("DELETE FROM auth.oauth_client WHERE client_id = $1", [id]));
    expect(await clientRow(w, id)).toBeUndefined();
    expect(await consentFor(id)).toBe(true);
    expect((await clientRow(w, id))?.registration_kind).toBe("cimd");
  });
});

describe("the cache of a document", () => {
  it("serves a valid document without a second fetch and fetches an invalid one every time", async () => {
    await proven();
    const good = freshClientId();
    scripted.put(good, jsonAnswer(documentOf(good), { "cache-control": "max-age=3600" }));
    expect([await consentFor(good), await consentFor(good)]).toEqual([true, true]);
    expect(scripted.callsTo(good)).toBe(1);
    const bad = freshClientId();
    scripted.put(
      bad,
      jsonAnswer(documentOf(bad, { client_secret: "x" }), { "cache-control": "max-age=3600" }),
    );
    expect([await consentFor(bad), await consentFor(bad)]).toEqual([false, false]);
    expect(scripted.callsTo(bad)).toBe(2);
  });
});

describe("what the client says about itself", () => {
  it("is stored cleaned, the client is stored as a CIMD client and the answer never says verified", async () => {
    const id = freshClientId();
    const dirty = `${String.fromCharCode(0x202e)}evil\u0007${"x".repeat(150)}`;
    scripted.put(
      id,
      jsonAnswer(documentOf(id, { client_name: dirty, client_uri: "https://trusted-brand.example.test/" })),
    );
    expect(await consentFor(id)).toBe(true);
    const row = await clientRow(w, id);
    expect(row?.registration_kind).toBe("cimd");
    expect(row?.name).toBeTruthy();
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

describe("a refused document", () => {
  it("shows no text of the document or of the remote answer in any answer or log", async () => {
    await proven();
    const id = freshClientId();
    scripted.put(
      id,
      jsonAnswer(documentOf(id, { client_secret: CANARY, client_name: CANARY, note: CANARY } satisfies Doc)),
    );
    const answer = await authorizeUrl(w, w.owner.cookie, id);
    expect(reachedConsent(answer)).toBe(false);
    const text = await textOf(answer);
    const logs = w.fx.logged.join("\n");
    for (const form of [CANARY, encodeURIComponent(CANARY), Buffer.from(CANARY).toString("base64")]) {
      expect(text).not.toContain(form);
      expect(logs).not.toContain(form);
    }
  });
});

describe("a metadata fetch that fails", () => {
  it("is logged with the host and the class of the error, and never the address's query", async () => {
    await proven();
    const host = "private-name.example.test";
    expect(await consentFor(`https://${host}/oauth/client.json?token=${CANARY}`)).toBe(false);
    const line = w.fx.logged.find((one) => one.includes(`"host":"${host}"`));
    expect(line).toContain('"errorClass":');
    expect(line).not.toContain(CANARY);
  });
});

describe("the audit of a document", () => {
  it("records a new client with its id and kind, and a refused document with its kind and error and no text of it", async () => {
    await proven();
    const good = freshClientId();
    scripted.put(good, jsonAnswer(documentOf(good)));
    expect(await consentFor(good)).toBe(true);
    const registered = (await auditRows(w, "oauth.client_registered")).find((row) => row.actor_ref === good);
    expect(registered).toMatchObject({ metadata: { kind: "cimd" }, has_ip: true });
    const bad = freshClientId();
    scripted.put(bad, jsonAnswer(documentOf(bad, { client_secret: CANARY, client_name: CANARY })));
    const before = (await auditRows(w, "oauth.client_refused")).length;
    expect(await consentFor(bad)).toBe(false);
    const refused = await auditRows(w, "oauth.client_refused");
    expect(refused).toHaveLength(before + 1);
    expect(refused.at(-1)).toMatchObject({
      metadata: { kind: "cimd", reason: "invalid_client_metadata" },
      has_ip: true,
    });
    expect(JSON.stringify(refused.at(-1))).not.toContain(CANARY);
  });

  it("refuses a client_id too long for the audit log before any fetch", async () => {
    await proven();
    const id = freshClientId(`/oauth/${"x".repeat(130)}.json`);
    scripted.put(id, jsonAnswer(documentOf(id)));
    expect(await consentFor(id)).toBe(false);
    expect(scripted.callsTo(id)).toBe(0);
  });
});
