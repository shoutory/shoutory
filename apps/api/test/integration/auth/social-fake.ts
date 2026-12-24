import type { EgressRequest, EgressResponse } from "@shoutory/provider-sdk/egress";
import { makeInstanceAdmin } from "../../support/instance-admin.js";
import { type Fixture, Jar, ORIGIN, PASSWORD, signedInWhileOpen } from "./harness.js";

export const STATE_COOKIE = "__Host-shoutory_oauth_state";
export const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
export const GITHUB_TOKEN_URL = "https://github.com/login/oauth/access_token";
export const CLIENT_ID = "social-client-id-test-1";
export const CLIENT_SECRET = "social-client-secret-test-1";
export const OWNER_EMAIL = "social-owner-1@example.test";

/** Values a provider hands over; none may be stored or shown anywhere. */
export const CANARY = {
  access: "canary-access-token-marker",
  refresh: "canary-refresh-token-marker",
  idTokenClaim: "canary-id-claim-marker",
} as const;

export type ProviderId = "google" | "github";

export interface GoogleClaims {
  readonly sub: string;
  readonly email?: string;
  readonly email_verified?: unknown;
  readonly name?: string;
  readonly iss?: string;
  readonly aud?: string;
  readonly exp?: number;
}

export interface GithubProfile {
  readonly id: number;
  /** The public profile address, which GitHub may leave empty or set to a non-primary one. */
  readonly publicEmail?: string | null;
  readonly emails: ReadonlyArray<{ email: string; primary: boolean; verified: boolean }>;
}

const b64 = (value: object): string => Buffer.from(JSON.stringify(value)).toString("base64url");

export function googleIdToken(claims: GoogleClaims, clientId = CLIENT_ID): string {
  const body = {
    iss: "https://accounts.google.com",
    aud: clientId,
    exp: Math.floor(Date.now() / 1000) + 3600,
    iat: Math.floor(Date.now() / 1000),
    picture: CANARY.idTokenClaim,
    ...claims,
  };
  return `${b64({ alg: "RS256", kid: "fake" })}.${b64(body)}.signature-not-checked`;
}

/**
 * The provider side of a login: the two token endpoints (a stub of the global fetch for exactly those two URLs) and
 * the GitHub profile calls (the egress fetch handed to the auth service). No other URL is answered.
 */
export class SocialFake {
  readonly google = new Map<string, GoogleClaims>();
  readonly github = new Map<string, GithubProfile>();
  readonly requested: string[] = [];
  /** The next GitHub profile call fails the way a dropped connection does. */
  profileDown = false;
  private original: typeof fetch | undefined;

  readonly githubFetch = async (request: EgressRequest): Promise<EgressResponse> => {
    this.requested.push(request.url);
    if (this.profileDown) throw new TypeError("fetch failed");
    const token = (request.headers?.Authorization ?? request.headers?.authorization ?? "").replace(
      /^Bearer /i,
      "",
    );
    const profile = this.github.get(token.replace(/^gh-access-/, ""));
    if (!profile) return this.json(401, { message: "Bad credentials" });
    const url = new URL(request.url);
    if (url.hostname !== "api.github.com") throw new Error(`unexpected host ${url.hostname}`);
    if (url.pathname === "/user") {
      return this.json(200, {
        id: profile.id,
        login: `login-${profile.id}`,
        name: "Github Person",
        email: profile.publicEmail ?? null,
        avatar_url: null,
      });
    }
    if (url.pathname === "/user/emails") {
      // https://docs.github.com/en/rest/users/emails (read 2026-12-03): 30 entries a page by default, 100 at most
      const perPage = Math.min(Number(url.searchParams.get("per_page") ?? 30), 100);
      const page = Number(url.searchParams.get("page") ?? 1);
      return this.json(200, profile.emails.slice((page - 1) * perPage, page * perPage));
    }
    return this.json(404, {});
  };

  private json(status: number, body: unknown): EgressResponse {
    return {
      status,
      headers: { "content-type": "application/json" },
      body: new TextEncoder().encode(JSON.stringify(body)),
      url: "https://api.github.com/",
    };
  }

  install(): void {
    this.original = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      this.requested.push(url);
      const form = new URLSearchParams(String(init?.body ?? ""));
      const code = form.get("code") ?? "";
      if (url === GOOGLE_TOKEN_URL) return this.answerGoogle(code, form.get("client_id") ?? CLIENT_ID);
      if (url === GITHUB_TOKEN_URL) return this.answerGithub(code);
      throw new Error(`the test network answers only the two token endpoints, not ${url}`);
    }) as typeof fetch;
  }

  restore(): void {
    if (this.original) globalThis.fetch = this.original;
    this.original = undefined;
    this.requested.length = 0;
  }

  private answerGoogle(code: string, clientId: string): Response {
    const claims = this.google.get(code);
    if (!claims) return Response.json({ error: "invalid_grant" }, { status: 400 });
    return Response.json({
      access_token: CANARY.access,
      refresh_token: CANARY.refresh,
      id_token: googleIdToken(claims, clientId),
      expires_in: 3599,
      token_type: "Bearer",
      scope: "openid email profile",
    });
  }

  private answerGithub(code: string): Response {
    if (!this.github.has(code)) return Response.json({ error: "bad_verification_code" });
    return Response.json({ access_token: `gh-access-${code}`, token_type: "bearer", scope: "user:email" });
  }
}

/** The auth routes answer a bare body, as the library's own routes do. */
export const bare = <T = Record<string, unknown>>(response: Response): Promise<T> =>
  response.json() as Promise<T>;

export const codeOf = async (response: Response): Promise<string> =>
  ((await response.json()) as { error?: { code: string } }).error?.code ?? "no_error";

/** The operator saves the credentials of one provider through the Z-04 route, as the owner with a fresh step-up. */
export async function configure(
  fx: Fixture,
  id: ProviderId,
  options: { clientId?: string; clientSecret?: string; clear?: boolean } = {},
): Promise<Response> {
  const owner = new Jar(await freshOwner(fx));
  return fx.request(`/api/v1/admin/social-providers/${id}`, {
    method: "PUT",
    headers: owner.header,
    body: options.clear
      ? {}
      : { client_id: options.clientId ?? CLIENT_ID, client_secret: options.clientSecret ?? CLIENT_SECRET },
  });
}

let ownerCookie: WeakMap<Fixture, string> | undefined;
export async function ownerSession(fx: Fixture): Promise<string> {
  ownerCookie ??= new WeakMap();
  const known = ownerCookie.get(fx);
  if (known) return known;
  const cookie = await signedInWhileOpen(fx, OWNER_EMAIL);
  await fx.admin((client) => makeInstanceAdmin(client, OWNER_EMAIL));
  ownerCookie.set(fx, cookie);
  return cookie;
}

/** A new password sign-in of the owner, so the session carries a step-up from this moment. */
export async function freshOwner(fx: Fixture): Promise<string> {
  await ownerSession(fx);
  const answer = await fx.request("/api/auth/sign-in/email", {
    body: { email: OWNER_EMAIL, password: PASSWORD },
  });
  return answer.headers
    .getSetCookie()
    .map((line) => line.split(";")[0])
    .join("; ");
}

export interface Started {
  readonly url: URL;
  readonly state: string;
  readonly jar: Jar;
  readonly response: Response;
}

/** The browser presses the provider button: the answer carries the provider address and the state cookie. */
export async function start(
  fx: Fixture,
  provider: ProviderId,
  jar: Jar = new Jar(),
  peer?: string,
): Promise<Started> {
  const response = await fx.request("/api/auth/social/start", {
    body: { provider },
    headers: jar.header,
    ...(peer ? { peer } : {}),
  });
  if (response.status !== 200) return { url: new URL(ORIGIN), state: "", jar, response };
  const body = await bare(response.clone());
  const url = new URL(String(body.url));
  jar.add(response);
  return { url, state: url.searchParams.get("state") ?? "", jar, response };
}

/** The provider sends the browser back with a code. The answer is the 302 and nothing else. */
export const callback = (
  fx: Fixture,
  provider: ProviderId,
  query: Record<string, string>,
  jar: Jar,
  peer?: string,
): Promise<Response> =>
  fx.request(`/api/auth/callback/${provider}?${new URLSearchParams(query)}`, {
    method: "GET",
    // The provider sends the browser: a cross-site navigation from another origin.
    headers: { ...jar.header, "sec-fetch-site": "cross-site" },
    ...(peer ? { peer } : {}),
  });

/** A whole login: button, provider, return. */
export async function login(
  fx: Fixture,
  provider: ProviderId,
  code: string,
  jar: Jar = new Jar(),
  peer?: string,
): Promise<{ response: Response; jar: Jar; started: Started }> {
  const started = await start(fx, provider, jar, peer);
  // A login whose button does nothing proves nothing about the refusals after it.
  if (started.response.status !== 200) {
    throw new Error(`the provider button answered ${started.response.status}, not 200`);
  }
  const response = await callback(fx, provider, { code, state: started.state }, jar, peer);
  jar.add(response);
  return { response, jar, started };
}

export const sessionRows = (fx: Fixture, email: string): Promise<number> => fx.sessionCount(email);

export const usersWith = (fx: Fixture, email: string): Promise<number> =>
  fx.admin(async (client) =>
    Number((await client.query('SELECT count(*) FROM auth."user" WHERE email = $1', [email])).rows[0].count),
  );

export const accountsOf = (fx: Fixture, email: string) =>
  fx.admin(
    async (client) =>
      (
        await client.query(
          `SELECT a.provider_id, a.account_id, a.access_token, a.refresh_token, a.id_token, a.password
           FROM auth.account a JOIN auth."user" u ON u.id = a.user_id WHERE u.email = $1 ORDER BY a.created_at`,
          [email],
        )
      ).rows as Array<Record<string, string | null>>,
  );

export const auditActions = (fx: Fixture, email: string) =>
  fx.admin(
    async (client) =>
      (
        await client.query(
          `SELECT l.action, l.metadata FROM app.audit_logs l JOIN auth."user" u ON u.id::text = l.actor_ref
          WHERE u.email = $1 ORDER BY l.at, l.id`,
          [email],
        )
      ).rows as Array<{ action: string; metadata: Record<string, unknown> }>,
  );

export const sessionCookieOf = (response: Response): string | undefined =>
  response.headers
    .getSetCookie()
    .find((line) => line.startsWith("__Host-shoutory_session=") && !/^__Host-shoutory_session=;/.test(line));

export { PASSWORD };
