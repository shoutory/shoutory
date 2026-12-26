import { AsyncLocalStorage } from "node:async_hooks";
import type { EgressRequest, EgressResponse } from "@shoutory/provider-sdk/egress";
import { z } from "zod";
import { emailAddress } from "./paths.js";
import {
  GITHUB_API_HOST,
  type SocialCredentials,
  type SocialId,
  socialRedirectUri,
} from "./social-credentials.js";

/** What one callback learns while the library runs it; the handler reads it afterwards. */
export interface SocialCell {
  /** The address the provider vouched for, lowercase, once the profile is read. */
  email?: string;
  /** The provider's own id of the account the answer is about. */
  accountId?: string;
  /** Whether the sign-up gate lets that address create an account. */
  open: boolean;
  /** The provider answered with an address on a domain that requires the company sign-in. */
  enforced: boolean;
  /** The provider answered with an address it does not vouch for. */
  unverified: boolean;
  /** The provider vouched for something our rule does not take as an address. */
  addressRefused: boolean;
  /** The second factor replaced the new session with a challenge. */
  twoFactor: boolean;
  /** The identifier of the challenge that replaced the session. */
  challenge?: string;
  userCreated: boolean;
  /** A provider identity was attached to an account that already existed. */
  linked: boolean;
  /** The account the identity was attached to. */
  linkedUserId?: string;
}

const cells = new AsyncLocalStorage<SocialCell>();

export const newSocialCell = (): SocialCell => ({
  open: false,
  enforced: false,
  unverified: false,
  addressRefused: false,
  twoFactor: false,
  userCreated: false,
  linked: false,
});

export const withSocialCell = <T>(cell: SocialCell, run: () => Promise<T>): Promise<T> =>
  cells.run(cell, run);

/** The library may create a user for the address the provider vouched for, when the gate allowed it. */
export function socialSignupOpen(email: string): boolean {
  const cell = cells.getStore();
  return cell?.open === true && cell.email === email.toLowerCase();
}

/** A company sign-in decided that this address may get an account: the library may create the user. */
export function openSignupFor(email: string): void {
  const cell = cells.getStore();
  if (!cell) return;
  cell.email = email.toLowerCase();
  cell.open = true;
}

export function noteUserCreated(): void {
  const cell = cells.getStore();
  if (cell) cell.userCreated = true;
}

export function noteAccountCreated(userId: string): void {
  const cell = cells.getStore();
  if (!cell || cell.userCreated) return;
  cell.linked = true;
  cell.linkedUserId = userId;
}

export function noteTwoFactor(challenge: string): void {
  const cell = cells.getStore();
  if (!cell) return;
  cell.twoFactor = true;
  cell.challenge = challenge;
}

interface Profile {
  readonly id: string;
  readonly name: string;
  readonly image: string | undefined;
}

/**
 * The one place a provider's answer becomes an identity: only an address the provider vouches for is accepted, the
 * address is lowercased, and the sign-up gate is asked once for it.
 */
async function identity(
  deps: Pick<Deps, "gate" | "enforced">,
  email: string,
  verified: boolean,
  profile: Profile,
) {
  const cell = cells.getStore();
  if (!cell) return null;
  if (!verified) {
    cell.unverified = true;
    return null;
  }
  const address = emailAddress.safeParse(email);
  if (!address.success) {
    cell.addressRefused = true;
    return null;
  }
  const lowered = address.data.toLowerCase();
  cell.email = lowered;
  cell.accountId = profile.id;
  // An address on a domain that requires the company sign-in makes no account and no session here.
  if (await deps.enforced(lowered)) {
    cell.enforced = true;
    return null;
  }
  cell.open = await deps.gate(lowered);
  // The library keys the account on the subject in `data` (`sub` for Google, `id` for GitHub); each provider's own
  // profile type is far wider than the one field read, hence the cast.
  return {
    user: {
      name: profile.name,
      email: lowered,
      emailVerified: true,
      ...(profile.image === undefined ? {} : { image: profile.image }),
    },
    data: { id: profile.id, sub: profile.id } as never,
  };
}

const GOOGLE_ISSUERS: readonly string[] = ["https://accounts.google.com", "accounts.google.com"];
const googleClaims = z.object({
  iss: z.string(),
  aud: z.union([z.string(), z.array(z.string())]),
  exp: z.number(),
  sub: z.string().min(1).max(255),
  email: z.string().min(3).max(320).optional(),
  email_verified: z.unknown(),
  name: z.string().max(200).optional(),
  picture: z.string().max(2048).optional(),
});

// The id token came from Google's token endpoint over TLS in answer to our own code; its issuer, audience and expiry
// are still checked here, and the signature is not (the library verifies it only for a token a browser hands over).
function readGoogleClaims(idToken: string | undefined, clientId: string, nowMs: number) {
  const payload = idToken?.split(".")[1];
  if (payload === undefined) return undefined;
  let raw: unknown;
  try {
    raw = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
  const parsed = googleClaims.safeParse(raw);
  if (!parsed.success) return undefined;
  const claims = parsed.data;
  const audiences = typeof claims.aud === "string" ? [claims.aud] : claims.aud;
  const valid =
    GOOGLE_ISSUERS.includes(claims.iss) && audiences.includes(clientId) && claims.exp * 1000 > nowMs;
  return valid ? claims : undefined;
}

export interface Deps {
  readonly credentials: SocialCredentials;
  readonly githubFetch: (request: EgressRequest) => Promise<EgressResponse>;
  readonly gate: (email: string) => Promise<boolean>;
  /** Whether the address is on a domain that requires the company sign-in. */
  readonly enforced: (email: string) => Promise<boolean>;
  readonly now: () => number;
  readonly publicOrigin: string;
}

const googleUserInfo = (deps: Deps) => async (tokens: { idToken?: string | undefined }) => {
  const claims = readGoogleClaims(tokens.idToken, deps.credentials.clientId("google"), deps.now());
  if (!claims?.email) return null;
  return identity(deps, claims.email, claims.email_verified === true, {
    id: claims.sub,
    name: claims.name ?? "",
    image: claims.picture,
  });
};

const githubProfile = z.object({
  id: z.union([z.number(), z.string()]),
  login: z.string().optional(),
  name: z.string().nullish(),
  avatar_url: z.string().nullish(),
});
const githubEmails = z.array(z.object({ email: z.string(), primary: z.boolean(), verified: z.boolean() }));
const GITHUB_TIMEOUT_MS = 10_000;
const GITHUB_MAX_BYTES = 1_000_000;

async function githubJson(deps: Deps, path: string, accessToken: string): Promise<unknown> {
  const answer = await deps.githubFetch({
    url: `https://${GITHUB_API_HOST}${path}`,
    headers: {
      Authorization: `Bearer ${accessToken}`,
      Accept: "application/vnd.github+json",
      "User-Agent": "shoutory",
    },
    timeoutMs: GITHUB_TIMEOUT_MS,
    maxBytes: GITHUB_MAX_BYTES,
  });
  if (answer.status !== 200) return undefined;
  return JSON.parse(new TextDecoder().decode(answer.body));
}

// The address is the account's primary one and it must be verified; the public profile address is never used.
const githubUserInfo = (deps: Deps) => async (tokens: { accessToken?: string | undefined }) => {
  if (!tokens.accessToken) return null;
  const profile = githubProfile.safeParse(await githubJson(deps, "/user", tokens.accessToken));
  const emails = githubEmails.safeParse(
    await githubJson(deps, "/user/emails?per_page=100", tokens.accessToken),
  );
  if (!profile.success || !emails.success) return null;
  const primary = emails.data.find((entry) => entry.primary);
  if (!primary) return null;
  return identity(deps, primary.email, primary.verified, {
    id: String(profile.data.id),
    name: profile.data.name || profile.data.login || "",
    image: profile.data.avatar_url ?? undefined,
  });
};

// The library reads each client id once when it starts and warns about an empty one. No handler calls it for a provider
// that is not configured, so this value is never sent anywhere.
const UNSET = "not-configured";

/**
 * Both providers are always registered. The library reads the credentials when it uses them, so the getters answer
 * from the cache that the handler refreshed just before the call.
 */
export function socialProviders(deps: Deps) {
  const { credentials } = deps;
  return {
    google: {
      get clientId() {
        return credentials.clientId("google") || UNSET;
      },
      get clientSecret() {
        return credentials.clientSecret("google");
      },
      redirectURI: socialRedirectUri(deps.publicOrigin, "google"),
      includeGrantedScopes: false,
      getUserInfo: googleUserInfo(deps),
    },
    github: {
      get clientId() {
        return credentials.clientId("github") || UNSET;
      },
      get clientSecret() {
        return credentials.clientSecret("github");
      },
      redirectURI: socialRedirectUri(deps.publicOrigin, "github"),
      disableDefaultScope: true,
      scope: ["user:email"],
      getUserInfo: githubUserInfo(deps),
    },
  } satisfies Record<SocialId, unknown>;
}

/** The provider's tokens are never kept: the account row holds only the provider and the subject. */
export const withoutProviderTokens = <T extends object>(account: T) => ({
  data: {
    ...account,
    accessToken: null,
    refreshToken: null,
    idToken: null,
    accessTokenExpiresAt: null,
    refreshTokenExpiresAt: null,
  },
});
