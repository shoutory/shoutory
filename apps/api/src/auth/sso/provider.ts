import { createHash } from "node:crypto";
import { type Aad, EnvelopeError, FORMAT_VERSION, open } from "@shoutory/core/crypto";
import type { KeyProvider } from "@shoutory/core/keys";
import type { AppPool } from "@shoutory/db/pool";
import type { OperatorPolicy } from "@shoutory/provider-sdk/egress/policy";
import { z } from "zod";
import { openSignupFor } from "../social.js";
import { onceMore } from "../transaction.js";
import { readIdentity } from "./callback.js";
import { currentSsoCell, type SsoFailure } from "./cell.js";
import { createDiscoveryCache, type Discovery, discover } from "./discovery.js";
import { foldedAddress } from "./domains.js";
import { verifyProviderIdToken } from "./id-token.js";
import { type SsoReason, SsoRefusal } from "./refusal.js";
import { tokenRequest } from "./token-request.js";

export interface SsoDeps {
  readonly pool: AppPool;
  readonly keys: KeyProvider;
  readonly fetch: typeof fetch;
  readonly operator: OperatorPolicy;
  readonly now: () => number;
}

/** One provider of one organization, with its client secret open, for the length of one request. */
interface Config {
  readonly id: string;
  readonly organizationId: string;
  readonly issuer: string;
  readonly clientId: string;
  readonly clientSecret: string;
  readonly groupsClaim: string;
  readonly salt: Buffer;
}

const DISCOVERY_TTL_MS = 10 * 60_000;
const DISCOVERY_ENTRIES = 256;
const BASE_SCOPES = ["openid", "email", "profile"];

const secretAad = (organizationId: string, providerId: string, generation: number): Aad => ({
  formatVersion: FORMAT_VERSION,
  scopeId: organizationId,
  ownerId: providerId,
  credentialKind: "sso_client_secret",
  generation,
});

const row = z.object({
  id: z.uuid(),
  organization_id: z.uuid(),
  issuer: z.string(),
  client_id: z.string(),
  groups_claim: z.string(),
  secret_generation: z.number().int(),
  secret_format_version: z.number().int(),
  secret_key_id: z.string(),
  secret_iv: z.instanceof(Buffer),
  secret_ciphertext: z.instanceof(Buffer),
  secret_auth_tag: z.instanceof(Buffer),
  secret_wrap_iv: z.instanceof(Buffer),
  secret_wrap_tag: z.instanceof(Buffer),
  secret_wrapped_dek: z.instanceof(Buffer),
  salt: z.instanceof(Buffer).nullable(),
});

async function loadConfig(deps: SsoDeps, providerId: string): Promise<Config | undefined> {
  const found = await deps.pool.query("SELECT * FROM app.sso_provider_open($1)", [providerId]);
  const parsed = row.safeParse(found.rows[0]);
  if (!parsed.success) return undefined;
  const r = parsed.data;
  const salt = r.salt;
  if (salt === null) return undefined;
  try {
    const secret = open(
      {
        formatVersion: r.secret_format_version,
        keyId: r.secret_key_id,
        iv: r.secret_iv,
        ciphertext: r.secret_ciphertext,
        tag: r.secret_auth_tag,
        wrapIv: r.secret_wrap_iv,
        wrapTag: r.secret_wrap_tag,
        wrappedDek: r.secret_wrapped_dek,
      },
      secretAad(r.organization_id, r.id, r.secret_generation),
      deps.keys,
      salt,
    );
    return {
      id: r.id,
      organizationId: r.organization_id,
      issuer: r.issuer,
      clientId: r.client_id,
      clientSecret: secret.expose(),
      groupsClaim: r.groups_claim,
      salt,
    };
  } catch (error) {
    if (error instanceof EnvelopeError) return undefined;
    throw error;
  }
}

const tokenAnswer = z.object({
  access_token: z.string().min(1),
  token_type: z.string(),
  id_token: z.string().min(1).optional(),
  refresh_token: z.string().min(1).optional(),
});

async function exchange(deps: SsoDeps, config: Config, found: Discovery, body: URLSearchParams) {
  const answer = await tokenRequest(deps.fetch, config, found, body);
  if (answer.status !== 200) throw new SsoRefusal("token_answer_invalid");
  const parsed = tokenAnswer.safeParse(await answer.json());
  if (!parsed.success) throw new SsoRefusal("token_answer_invalid");
  return parsed.data;
}

const challengeOf = (verifier: string): string => createHash("sha256").update(verifier).digest("base64url");

const FAILURES: Partial<Record<SsoReason, SsoFailure>> = {
  email_unverified: "unverified",
  email_invalid: "address_refused",
};

// What the cell records for the handler: the refusal word, and the word the browser is sent back with.
function refuse(error: SsoRefusal): null {
  const cell = currentSsoCell();
  if (!cell) return null;
  cell.refusal = error.reason;
  const other = error.reason.startsWith("groups_") ? "no_access" : "provider_refused";
  cell.failure = cell.failure ?? FAILURES[error.reason] ?? other;
  return null;
}

interface AuthorizationInput {
  state: string;
  codeVerifier: string;
  redirectURI: string;
  idTokenNonce?: string | undefined;
}

function authorizationUrl(config: Config, found: Discovery, input: AuthorizationInput): URL {
  const url = new URL(found.authorizationEndpoint);
  const scopes = found.offlineAccess ? [...BASE_SCOPES, "offline_access"] : BASE_SCOPES;
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", config.clientId);
  url.searchParams.set("redirect_uri", input.redirectURI);
  url.searchParams.set("scope", scopes.join(" "));
  url.searchParams.set("state", input.state);
  url.searchParams.set("nonce", input.idTokenNonce ?? "");
  url.searchParams.set("code_challenge", challengeOf(input.codeVerifier));
  url.searchParams.set("code_challenge_method", "S256");
  return url;
}

interface CodeInput {
  code: string;
  redirectURI: string;
  codeVerifier?: string | undefined;
}

// The code goes to the token endpoint with the verifier of the challenge sent out; an answer with no id token is no sign-in.
async function redeemCode(deps: SsoDeps, config: Config, found: Discovery, input: CodeInput) {
  const cell = currentSsoCell();
  if (found.responseIssuerAdvertised && cell?.responseIssuer === undefined) {
    throw new SsoRefusal("response_issuer_missing");
  }
  if (input.codeVerifier === undefined) throw new SsoRefusal("token_answer_invalid");
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    code: input.code,
    redirect_uri: input.redirectURI,
    code_verifier: input.codeVerifier,
  });
  const tokens = await exchange(deps, config, found, body);
  if (tokens.id_token === undefined) throw new SsoRefusal("token_answer_invalid");
  if (cell) cell.refreshToken = tokens.refresh_token;
  return { tokenType: tokens.token_type, accessToken: tokens.access_token, idToken: tokens.id_token };
}

interface UserInfoInput {
  idToken?: string | undefined;
  expectedIdTokenNonce?: string | undefined;
}

async function readUserInfo(deps: SsoDeps, config: Config, found: Discovery, tokens: UserInfoInput) {
  if (!tokens.idToken || !tokens.expectedIdTokenNonce || !currentSsoCell()) return null;
  try {
    const claims = await verifyProviderIdToken(tokens.idToken, {
      issuer: found.issuer,
      clientId: config.clientId,
      nonce: tokens.expectedIdTokenNonce,
      jwksUri: found.jwksUri,
      fetch: deps.fetch,
      now: deps.now,
    });
    return await decide(deps, config, readIdentity(claims, config.groupsClaim));
  } catch (error) {
    if (error instanceof SsoRefusal) return refuse(error);
    throw error;
  }
}

export function createSsoProvider(deps: SsoDeps, stateProviderId: () => Promise<string | undefined>) {
  const cache = createDiscoveryCache({
    maxEntries: DISCOVERY_ENTRIES,
    ttlMs: DISCOVERY_TTL_MS,
    now: deps.now,
  });
  const discovery = (config: Config) =>
    cache.resolve(config.id, config.issuer, () =>
      discover({ issuer: config.issuer, fetch: deps.fetch, operator: deps.operator }),
    );

  const build = (config: Config) => ({
    id: "sso",
    name: "Company account",
    issuer: config.issuer,
    requiresIdTokenNonce: true,
    accountSubject: ({ profile }: { profile: { accountKey: string } }) => profile.accountKey,
    createAuthorizationURL: async (input: AuthorizationInput) =>
      authorizationUrl(config, await discovery(config), input),
    validateAuthorizationCode: async (input: CodeInput) =>
      redeemCode(deps, config, await discovery(config), input),
    getUserInfo: async (tokens: UserInfoInput) => readUserInfo(deps, config, await discovery(config), tokens),
  });

  return {
    async entry(): Promise<unknown> {
      const cell = currentSsoCell();
      const id = cell?.providerId ?? (await stateProviderId());
      const config = id === undefined ? undefined : await loadConfig(deps, id);
      // The way back learns its provider from the state record; the steps after the library read it from the cell.
      if (cell && config) cell.providerId = config.id;
      return config === undefined ? { id: "sso:none" } : build(config);
    },
    loadConfig: (providerId: string) => loadConfig(deps, providerId),
  };
}

async function decide(deps: SsoDeps, config: Config, identity: ReturnType<typeof readIdentity>) {
  const cell = currentSsoCell();
  if (!cell) return null;
  // The database compares the folded form, and the account is made under it too, so one person is one address.
  const email = foldedAddress(identity.email);
  // It can take an account over, whose password a write beside it may hold.
  const decided =
    email === undefined
      ? undefined
      : await onceMore(() =>
          deps.pool.query<{ outcome: string; user_id: string | null }>(
            "SELECT outcome, user_id FROM app.sso_identity_decide($1, $2, $3, $4, $5)",
            [config.id, identity.sub, email, cell.caller?.requestId, cell.caller?.ipHmac],
          ),
        );
  const answer = decided?.rows[0];
  if (email === undefined || !answer || answer.outcome === "refused") {
    cell.failure = "no_access";
    return null;
  }
  const outcome = answer.outcome === "existing" || answer.outcome === "link" ? answer.outcome : "create";
  cell.decision = {
    outcome,
    userId: answer.user_id ?? undefined,
    sub: identity.sub,
    groups: identity.groups,
  };
  if (outcome === "create") openSignupFor(email);
  const accountKey = createHash("sha256").update(`${config.issuer}\n${identity.sub}`).digest("hex");
  cell.accountKey = accountKey;
  return {
    user: { name: identity.name, email, emailVerified: true },
    data: { id: accountKey, accountKey },
  };
}

export type { Config as SsoConfig };
