import { oauthProvider, verifyOAuthQueryParams } from "@better-auth/oauth-provider";
import { SCOPES } from "@shoutory/core/authz/scopes";
import {
  ACCESS_PREFIX,
  generateAccessTokenBody,
  generateRefreshTokenBody,
  REFRESH_PREFIX,
} from "./tokens.js";

const OAUTH_SCOPES: readonly string[] = [...SCOPES, "offline_access"];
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
  return (new URLSearchParams(oauthQuery).get("scope") ?? "").split(" ").filter((scope) => scope !== "");
}

const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(["127.0.0.1", "[::1]"]);

// The library's own match is exact, except that a registered native loopback address may come back on another port.
// Of that exception only the two numeric loopback addresses stay: a name that resolves there is not one.
export function redirectAllowed(
  redirectUri: string,
  registered: readonly string[],
  builtIn: boolean,
): boolean {
  if (!builtIn || redirectUri.includes("#")) return false;
  return registered.includes(redirectUri) || LOOPBACK_HOSTS.has(hostOf(redirectUri));
}

function hostOf(text: string): string {
  try {
    return new URL(text).hostname;
  } catch {
    return "";
  }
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
    enforcePerClientResources: true,
    grantTypes: ["authorization_code", "refresh_token"],
    codeExpiresIn: CODE_SECONDS,
    accessTokenExpiresIn: ACCESS_SECONDS,
    refreshTokenExpiresIn: REFRESH_SECONDS,
    prefix: { opaqueAccessToken: ACCESS_PREFIX, refreshToken: REFRESH_PREFIX },
    generateOpaqueAccessToken: generateAccessTokenBody,
    generateRefreshToken: generateRefreshTokenBody,
    validateRedirectUri: redirectAllowed,
  });
  // Only private_key_jwt clients use the assertion table and none is accepted, so the startup schema check skips it.
  const schema = plugin.schema as Record<string, { disableMigration?: boolean } | undefined>;
  const assertions = schema.oauthClientAssertion;
  if (assertions) assertions.disableMigration = true;
  return plugin;
}
