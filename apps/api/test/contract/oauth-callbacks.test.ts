import { describe, expect, it } from "vitest";
import { checkRedirectUris } from "../../src/auth/oauth-provider/callbacks.js";
import { vetCimdDocument } from "../../src/auth/oauth-provider/client-metadata.js";

type Kind = "cimd" | "dcr" | "k08";
const KINDS: Kind[] = ["cimd", "dcr", "k08"];
const check = (
  kind: Kind,
  uris: string[],
  over: { applicationType?: "web" | "native"; authMethod?: string; clientId?: string } = {},
) =>
  checkRedirectUris(uris, {
    kind,
    applicationType: over.applicationType ?? "web",
    authMethod: over.authMethod ?? "none",
    ...(kind === "cimd"
      ? { clientId: over.clientId ?? "https://claude.ai/oauth/mcp-oauth-client-metadata" }
      : {}),
  });

// One row for each client of the research table that has an official source; its callback and the kind of app it is.
const LISTED: [string, string, "web" | "native", string?][] = [
  ["Claude", "https://claude.ai/api/mcp/auth_callback", "web"],
  [
    "ChatGPT stable address",
    "https://chatgpt.com/connector_platform_oauth_redirect",
    "web",
    "https://chatgpt.com/oauth/client.json",
  ],
  [
    "ChatGPT per-callback address",
    "https://chatgpt.com/connector/oauth/abc_DEF-123",
    "web",
    "https://chatgpt.com/oauth/abc_DEF-123/client.json",
  ],
  ["Claude Code on localhost", "http://localhost:3118/callback", "native"],
  ["Claude Code on 127.0.0.1", "http://127.0.0.1:3118/callback", "native"],
  ["Codex", "http://127.0.0.1:41234/callback", "native"],
  ["VS Code on loopback", "http://127.0.0.1:33418/", "native"],
  ["VS Code on vscode.dev", "https://vscode.dev/redirect", "web", "https://vscode.dev/oauth/client.json"],
  ["Gemini CLI", "http://localhost:41111/oauth/callback", "native"],
  [
    "Gemini Enterprise",
    "https://vertexaisearch.cloud.google.com/oauth-redirect",
    "web",
    "https://vertexaisearch.cloud.google.com/client.json",
  ],
  [
    "Cursor on cursor.com",
    "https://www.cursor.com/agents/mcp/oauth/callback",
    "web",
    "https://www.cursor.com/client.json",
  ],
  ["Cursor on loopback", "http://localhost:8787/callback", "native"],
  [
    "Claude on claude.com",
    "https://claude.com/api/mcp/auth_callback",
    "web",
    "https://claude.com/client.json",
  ],
  [
    "Cursor's bot callback",
    "https://www.cursor.com/bot/mcp/oauth/callback",
    "web",
    "https://www.cursor.com/client.json",
  ],
  ["VS Code Insiders", "https://insiders.vscode.dev/redirect", "web", "https://vscode.dev/oauth/client.json"],
  [
    "Copilot Studio",
    "https://global.consent.azure-apim.net/redirect",
    "web",
    "https://global.consent.azure-apim.net/client.json",
  ],
  [
    "Microsoft 365 Copilot",
    "https://teams.microsoft.com/api/platform/v1.0/oAuthRedirect",
    "web",
    "https://teams.microsoft.com/client.json",
  ],
  [
    "Grok on grok.com",
    "https://grok.com/connectors-oauth-exchange-code/",
    "web",
    "https://grok.com/oauth/mcp-client.json",
  ],
  [
    "Grok on console.x.ai",
    "https://console.x.ai/connectors-oauth-exchange-code/",
    "web",
    "https://console.x.ai/client.json",
  ],
  [
    "Perplexity",
    "https://www.perplexity.ai/rest/connections/oauth_callback",
    "web",
    "https://www.perplexity.ai/.well-known/mcp-client.json",
  ],
  [
    "Perplexity on perplexity.com",
    "https://www.perplexity.com/rest/connections/oauth_callback",
    "web",
    "https://www.perplexity.com/client.json",
  ],
  [
    "Perplexity Enterprise",
    "https://enterprise.perplexity.ai/rest/connections/oauth_callback",
    "web",
    "https://enterprise.perplexity.ai/client.json",
  ],
  [
    "Perplexity Enterprise on perplexity.com",
    "https://enterprise.perplexity.com/rest/connections/oauth_callback",
    "web",
    "https://enterprise.perplexity.com/client.json",
  ],
  [
    "the Gemini app, a /r/ address",
    "https://oauth-redirect.googleusercontent.com/r/user_bound-abc_1",
    "web",
    "https://oauth-redirect.googleusercontent.com/client.json",
  ],
  [
    "the Gemini app, an /a/ address",
    "https://oauth-redirect.googleusercontent.com/a/abc/def-2",
    "web",
    "https://oauth-redirect.googleusercontent.com/client.json",
  ],
];

// The two private-use values: exact, for a document or a dynamic client only, never for a third-party app.
const PRIVATE_USE = [
  ["Cursor", "cursor://anysphere.cursor-mcp/oauth/callback"],
  ["Claude", "claude://claude.ai/mcp-auth-callback/sdk"],
] as const;

type Row = [Kind, string, string, "web" | "native", string | undefined];
const ACCEPTED: Row[] = KINDS.flatMap((kind) =>
  LISTED.map(
    ([client, uri, applicationType, clientId]): Row => [kind, client, uri, applicationType, clientId],
  ),
);

describe("the callbacks a registered client may use", () => {
  it.each(ACCEPTED)("%s accepts the callback of %s", (kind, _client, uri, applicationType, clientId) => {
    expect(check(kind, [uri], { applicationType, ...(clientId ? { clientId } : {}) })).toEqual({
      ok: true,
    });
  });

  it.each(
    KINDS.flatMap((kind) =>
      [
        ["a lookalike host", "https://claude.ai.evil.example.test/api/mcp/auth_callback"],
        ["a userinfo trick", "https://claude.ai@evil.example.test/api/mcp/auth_callback"],
        ["plain http off the loopback", "http://claude.ai/api/mcp/auth_callback"],
        ["a fragment", "https://claude.ai/api/mcp/auth_callback#x"],
        ["a wildcard host", "https://*.claude.ai/api/mcp/auth_callback"],
        ["a javascript address", "javascript:alert(1)"],
        ["a data address", "data:text/html,x"],
        ["a file address", "file:///etc/passwd"],
        ["a private-use scheme", "myapp://callback"],
        ["an https loopback", "https://127.0.0.1/callback"],
        ["an address with credentials", "https://user:pw@claude.ai/api/mcp/auth_callback"],
        ["an empty value", ""],
      ].map(([name, uri]) => [kind, name, uri] as const),
    ),
  )("%s refuses %s", (kind, _name, uri) => {
    expect(check(kind, [uri as string], { applicationType: "native" }).ok).toBe(false);
  });
});

const MUST_NOT_TAKE = [
  ["Cursor on another path", "cursor://anysphere.cursor-mcp/other"],
  ["Cursor on another host", "cursor://anysphere.cursor-retrieval/oauth/callback"],
  ["Cursor with a query", "cursor://anysphere.cursor-mcp/oauth/callback?x=1"],
  ["Claude on another path", "claude://claude.ai/mcp-auth-callback/other"],
  ["Claude on another host", "claude://evil.example.test/mcp-auth-callback/sdk"],
  ["Grok's old scheme", "grokbot://mcp/oauth/callback"],
  ["Raycast", "raycast://oauth"],
  ["Windsurf", "windsurf://callback"],
  ["VS Code's own scheme", "vscode://ms-vscode.mcp/authorize"],
  ["another path on claude.com", "https://claude.com/other"],
  ["another path on console.x.ai", "https://console.x.ai/other/"],
  ["Grok's stale path", "https://grok.com/connectors/oauth/callback"],
  ["Microsoft's consent redirect", "https://teams.microsoft.com/api/platform/v1.0/oAuthConsentRedirect"],
  ["another path on the Gemini host", "https://oauth-redirect.googleusercontent.com/x/abc"],
  ["an empty Gemini id", "https://oauth-redirect.googleusercontent.com/r/"],
  ["a Gemini id with a query", "https://oauth-redirect.googleusercontent.com/r/abc?x=1"],
  ["a lookalike of claude.com", "https://claude.com.evil.example.test/api/mcp/auth_callback"],
  [
    "a lookalike of Perplexity",
    "https://www.perplexity.ai.evil.example.test/rest/connections/oauth_callback",
  ],
  ["a lookalike of the Gemini host", "https://oauth-redirect.googleusercontent.com.evil.example.test/r/abc"],
  ["a lookalike of console.x.ai", "https://console.x.ai.evil.example.test/connectors-oauth-exchange-code/"],
];

const NON_PRODUCTION_HOSTS = [
  ["Perplexity staging", "https://staging.perplexity.ai/rest/connections/oauth_callback"],
  ["Perplexity testing", "https://testing.perplexity.com/rest/connections/oauth_callback"],
  ["the Gemini sandbox host", "https://oauth-redirect-sandbox.googleusercontent.com/r/abc"],
  ["the Gemini test host", "https://oauth-redirect-test.googleusercontent.com/a/abc"],
];

describe("the private-use callbacks and the values the table must not take", () => {
  it.each(
    PRIVATE_USE.flatMap(([client, uri]) => [["cimd", client, uri] as const, ["dcr", client, uri] as const]),
  )("%s accepts the exact private-use callback of %s, whatever its client_id", (kind, _client, uri) => {
    expect(
      check(kind, [uri], { applicationType: "native", clientId: "https://app.customer.example.test/c.json" }),
    ).toEqual({ ok: true });
  });

  it.each(PRIVATE_USE)("k08 refuses the private-use callback of %s", (_client, uri) => {
    expect(check("k08", [uri], { applicationType: "native" }).ok).toBe(false);
  });

  it.each(KINDS.flatMap((kind) => MUST_NOT_TAKE.map(([name, uri]) => [kind, name, uri] as const)))(
    "%s refuses %s",
    (kind, _name, uri) => {
      expect(check(kind, [uri as string], { applicationType: "native" }).ok).toBe(false);
    },
  );

  it.each(
    ["cimd", "dcr"].flatMap((kind) => NON_PRODUCTION_HOSTS.map(([name, uri]) => [kind, name, uri] as const)),
  )("%s refuses %s", (kind, _name, uri) => {
    const clientId = `${new URL(uri as string).origin}/client.json`;
    expect(check(kind as Kind, [uri as string], { clientId }).ok).toBe(false);
  });
});

describe("the callbacks by kind of client", () => {
  it.each(["cimd", "dcr"] as const)(
    "%s refuses a host the table does not list, and k08 accepts the exact one",
    (kind) => {
      const uri = "https://app.customer.example.test/oauth/callback";
      expect(check(kind, [uri], { clientId: "https://app.customer.example.test/client.json" }).ok).toBe(
        false,
      );
      expect(check("k08", [uri]).ok).toBe(true);
    },
  );

  it("a CIMD client's redirect must also sit on the origin of its client_id, except loopback and vscode.dev", () => {
    const chatgpt = "https://chatgpt.com/connector_platform_oauth_redirect";
    expect(check("cimd", [chatgpt], { clientId: "https://claude.ai/oauth/x.json" }).ok).toBe(false);
    expect(check("dcr", [chatgpt]).ok).toBe(true);
    for (const exempt of ["http://127.0.0.1:3118/callback", "https://vscode.dev/redirect"]) {
      expect(
        check("cimd", [exempt], { applicationType: "native", clientId: "https://claude.ai/oauth/x.json" }),
      ).toEqual({ ok: true });
    }
  });

  it.each(KINDS)("%s takes a loopback callback only for a native client with authentication none", (kind) => {
    const uri = "http://127.0.0.1:3118/callback";
    expect(check(kind, [uri], { applicationType: "native" })).toEqual({ ok: true });
    expect(check(kind, [uri], { applicationType: "web" }).ok).toBe(false);
    expect(check(kind, [uri], { applicationType: "native", authMethod: "client_secret_basic" }).ok).toBe(
      false,
    );
  });

  it("one refused address refuses the whole list", () => {
    expect(check("dcr", ["https://claude.ai/api/mcp/auth_callback", "https://evil.example.test/cb"]).ok).toBe(
      false,
    );
  });
});

describe("the kind of app a metadata document is read as", () => {
  const CLAUDE_ID = "https://claude.ai/oauth/x.json";
  const kindOf = (redirect_uris: string[]) => {
    const vetted = vetCimdDocument(CLAUDE_ID, { client_id: CLAUDE_ID, redirect_uris });
    return vetted.ok ? vetted.metadata.application_type : "refused";
  };

  it.each([
    ["loopback callbacks only", ["http://127.0.0.1:3118/callback"], "native"],
    ["a private-use callback only", ["cursor://anysphere.cursor-mcp/oauth/callback"], "native"],
    [
      "a loopback and a private-use callback",
      ["http://127.0.0.1:3118/callback", "claude://claude.ai/mcp-auth-callback/sdk"],
      "native",
    ],
    [
      "a private-use and an https callback",
      ["claude://claude.ai/mcp-auth-callback/sdk", "https://claude.ai/api/mcp/auth_callback"],
      "web",
    ],
    [
      "a loopback and an https callback",
      ["http://127.0.0.1:3118/callback", "https://claude.ai/api/mcp/auth_callback"],
      "refused",
    ],
    ["an https callback only", ["https://claude.ai/api/mcp/auth_callback"], "web"],
  ])("reads %s as %s", (_name, uris, kind) => {
    // A mixed set is a web client, which may not hold a loopback callback, so that mix is refused.
    expect(kindOf(uris)).toBe(kind);
  });
});
