import { oauthProvider, verifyOAuthQueryParams } from "@better-auth/oauth-provider";
import { APP_SCOPES, KEY_ONLY_SCOPES } from "@shoutory/core/authz/scopes";
import {
  ACCESS_PREFIX,
  generateAccessTokenBody,
  generateRefreshTokenBody,
  REFRESH_PREFIX,
} from "./tokens.js";

export const OAUTH_SCOPES: readonly string[] = [...APP_SCOPES, "offline_access"];

// The scopes that give no right of their own cannot stand alone.
export const NO_RIGHT: ReadonlySet<string> = new Set(["offline_access", "openid", "profile", "email"]);
export const scopesAsked = (scope: string | null): string[] =>
  (scope ?? "").split(" ").filter((one) => one !== "");
export const grantableOf = (asked: readonly string[]): string[] =>
  asked.filter((scope) => !KEY_ONLY_SCOPES.has(scope));

/**
 * The `scope` an authorization request goes on with. An app that asks for nothing it may hold gets a name no client
 * has, so the library answers `invalid_scope` to the app's registered address and says why.
 */
export function scopeForApp(scope: string | null): string | null {
  const asked = scopesAsked(scope);
  const grantable = grantableOf(asked);
  if (grantable.length === asked.length) return scope;
  if (grantable.some((one) => !NO_RIGHT.has(one))) return grantable.join(" ");
  return asked
    .filter((one) => KEY_ONLY_SCOPES.has(one))
    .map((one) => `key-only:${one}`)
    .join(" ");
}
const SIGN_IN_PAGE = "/sign-in";
const CONSENT_PAGE = "/oauth/consent";
const CODE_SECONDS = 600;
const ACCESS_SECONDS = 3600;
const REFRESH_SECONDS = 30 * 24 * 60 * 60;

/** The two audiences a token can be issued for, by the path prefix of the routes that accept it. */
export interface Audiences {
  readonly api: string;
  readonly mcp: string;
}
export const audiencesOf = (origin: string): Audiences => ({ api: `${origin}/api/v1`, mcp: `${origin}/mcp` });

/** The scopes a signed authorization request asks for; nothing when its signature or expiry does not hold. */
export async function signedScopesOf(oauthQuery: string, secret: string): Promise<string[] | null> {
  if (!(await verifyOAuthQueryParams(oauthQuery, secret))) return null;
  return grantableOf(scopesAsked(new URLSearchParams(oauthQuery).get("scope")));
}

/** The authorization server: opaque tokens in our format, one plugin consent per client and user, no JWT plugin. */
export function oauthProviderPlugin(audiences: Audiences) {
  const plugin = oauthProvider({
    loginPage: SIGN_IN_PAGE,
    consentPage: CONSENT_PAGE,
    postLogin: {
      page: CONSENT_PAGE,
      consentReferenceId: ({ user }) => user.id,
      shouldRedirect: () => false,
    },
    disableJwtPlugin: true,
    scopes: [...OAUTH_SCOPES],
    resources: [audiences.api, audiences.mcp],
    // Only our own registration route calls the library's, in process, with metadata that has already been vetted.
    allowDynamicClientRegistration: true,
    allowUnauthenticatedClientRegistration: true,
    enforcePerClientResources: true,
    clientRegistrationDefaultResources: [audiences.api, audiences.mcp],
    grantTypes: ["authorization_code", "refresh_token"],
    codeExpiresIn: CODE_SECONDS,
    accessTokenExpiresIn: ACCESS_SECONDS,
    refreshTokenExpiresIn: REFRESH_SECONDS,
    prefix: { opaqueAccessToken: ACCESS_PREFIX, refreshToken: REFRESH_PREFIX },
    generateOpaqueAccessToken: generateAccessTokenBody,
    generateRefreshToken: generateRefreshTokenBody,
  });
  // Only private_key_jwt clients use the assertion table and none is accepted, so the startup schema check skips it.
  const schema = plugin.schema as Record<string, { disableMigration?: boolean } | undefined>;
  const assertions = schema.oauthClientAssertion;
  if (assertions) assertions.disableMigration = true;
  return plugin;
}
