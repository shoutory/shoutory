import { createHash, randomBytes } from "node:crypto";
import { oauthProvider } from "@better-auth/oauth-provider";
import { memoryAdapter } from "better-auth/adapters/memory";
import { betterAuth } from "better-auth/minimal";
import { describe, expect, it } from "vitest";

const ORIGIN = "https://app.example.test";
const API = `${ORIGIN}/api/auth`;
const RESOURCE = `${ORIGIN}/api/v1`;
const REDIRECT = "https://client.example.test/callback";
const PASSWORD = "password-test-1234";

const MODELS = [
  "user",
  "session",
  "account",
  "verification",
  "oauthClient",
  "oauthResource",
  "oauthClientResource",
  "oauthRefreshToken",
  "oauthAccessToken",
  "oauthConsent",
  "oauthClientAssertion",
];

// The plugin set under test is the one the slice ships: the oauth provider alone, no `jwt` plugin.
function createProbe(options: { readonly disableJwtPlugin: boolean }) {
  const auth = betterAuth({
    baseURL: ORIGIN,
    secret: "oauth-probe-secret-0123456789abcdef-0123",
    trustedOrigins: [ORIGIN],
    database: memoryAdapter(
      Object.fromEntries(MODELS.map((model) => [model, []])) as Record<string, never[]>,
    ),
    emailAndPassword: { enabled: true, requireEmailVerification: false },
    rateLimit: { enabled: false },
    telemetry: { enabled: false },
    plugins: [
      oauthProvider({
        loginPage: "/auth/sign-in",
        consentPage: "/oauth/consent",
        disableJwtPlugin: options.disableJwtPlugin,
        scopes: ["offline_access", "api:read"],
        resources: [RESOURCE],
        clientRegistrationDefaultResources: [RESOURCE],
        allowDynamicClientRegistration: true,
        allowUnauthenticatedClientRegistration: true,
        clientRegistrationDefaultScopes: ["api:read", "offline_access"],
        enforcePerClientResources: true,
      }),
    ],
  });
  return auth;
}

type Probe = ReturnType<typeof createProbe>;

const call = (auth: Probe, path: string, init: RequestInit & { cookie?: string } = {}) => {
  const { cookie, headers, ...rest } = init;
  return auth.handler(
    new Request(`${API}${path}`, {
      ...rest,
      redirect: "manual",
      headers: { origin: ORIGIN, ...(cookie ? { cookie } : {}), ...headers },
    }),
  );
};

const form = (body: Record<string, string>) => ({
  method: "POST",
  headers: { "content-type": "application/x-www-form-urlencoded" },
  body: new URLSearchParams(body).toString(),
});

async function signUp(auth: Probe): Promise<string> {
  const answer = await call(auth, "/sign-up/email", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "Probe", email: "probe-1@example.test", password: PASSWORD }),
  });
  expect(answer.status).toBe(200);
  return answer.headers
    .getSetCookie()
    .map((line) => line.split(";")[0])
    .join("; ");
}

async function register(auth: Probe): Promise<string> {
  const answer = await call(auth, "/oauth2/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      redirect_uris: [REDIRECT],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      scope: "api:read offline_access",
      client_name: "Probe client",
    }),
  });
  const body = (await answer.json()) as { client_id: string };
  expect(answer.status).toBe(201);
  return body.client_id;
}

const pkce = () => {
  const verifier = randomBytes(32).toString("base64url");
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
};

async function authorizeAndConsent(auth: Probe, cookie: string, clientId: string, challenge: string) {
  const query = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT,
    scope: "api:read offline_access",
    state: "state-probe-1",
    code_challenge: challenge,
    code_challenge_method: "S256",
    resource: RESOURCE,
    prompt: "consent",
  });
  const authorize = await call(auth, `/oauth2/authorize?${query}`, { cookie });
  expect(authorize.status).toBe(302);
  const consentUrl = new URL(authorize.headers.get("location") ?? "", ORIGIN);
  expect(consentUrl.pathname).toBe("/oauth/consent");
  const consent = await call(auth, "/oauth2/consent", {
    method: "POST",
    cookie,
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ accept: true, oauth_query: consentUrl.search.slice(1) }),
  });
  expect(consent.status).toBe(200);
  const target = new URL(((await consent.json()) as { url: string }).url);
  return { code: target.searchParams.get("code") ?? "", iss: target.searchParams.get("iss") };
}

const token = async (auth: Probe, body: Record<string, string>) => {
  const answer = await call(auth, "/oauth2/token", form(body));
  return { status: answer.status, body: (await answer.json()) as Record<string, unknown> };
};

describe("the oauth provider plugin set without the jwt plugin", () => {
  it("authorizes, issues opaque tokens and rotates the refresh token", async () => {
    const auth = createProbe({ disableJwtPlugin: true });
    const cookie = await signUp(auth);
    const clientId = await register(auth);
    const { verifier, challenge } = pkce();

    const { code, iss } = await authorizeAndConsent(auth, cookie, clientId, challenge);
    expect(code).not.toBe("");
    expect(iss).toBe(API);

    const issued = await token(auth, {
      grant_type: "authorization_code",
      client_id: clientId,
      code,
      code_verifier: verifier,
      redirect_uri: REDIRECT,
      resource: RESOURCE,
    });
    expect(issued.status).toBe(200);
    const access = String(issued.body.access_token);
    const refresh = String(issued.body.refresh_token);
    expect(access.split(".")).toHaveLength(1);
    expect(refresh).not.toBe("");

    const refreshed = await token(auth, {
      grant_type: "refresh_token",
      client_id: clientId,
      refresh_token: refresh,
      resource: RESOURCE,
    });
    expect(refreshed.status).toBe(200);
    expect(String(refreshed.body.refresh_token)).not.toBe(refresh);
    expect(String(refreshed.body.access_token).split(".")).toHaveLength(1);

    const replay = await token(auth, {
      grant_type: "refresh_token",
      client_id: clientId,
      refresh_token: refresh,
      resource: RESOURCE,
    });
    expect(replay.status).toBe(400);
    expect(replay.body.error).toBe("invalid_grant");

    const jwks = await call(auth, "/jwks");
    expect(jwks.status).toBe(404);
  });

  it("the plugin left on its default does not start without the jwt plugin", async () => {
    await expect(call(createProbe({ disableJwtPlugin: false }), "/ok")).rejects.toThrow("jwt_config");
  });
});
