import { EgressError, isPolicyRefusal } from "@shoutory/provider-sdk/egress/errors";
import { checkUrl, type OperatorPolicy } from "@shoutory/provider-sdk/egress/policy";
import { z } from "zod";
import { SsoRefusal } from "./refusal.js";

export interface Discovery {
  readonly issuer: string;
  readonly authorizationEndpoint: string;
  readonly tokenEndpoint: string;
  readonly jwksUri: string;
  readonly userinfoEndpoint?: string;
  /** The provider says it puts `iss` on the authorization response (RFC 9207). */
  readonly responseIssuerAdvertised: boolean;
  /** The provider lists `offline_access`, so a refresh token can be asked for. */
  readonly offlineAccess?: boolean;
  /** The provider accepts a client secret only in the Authorization header. */
  readonly tokenAuthBasicOnly?: boolean;
}

export interface DiscoverInput {
  readonly issuer: string;
  readonly fetch: typeof fetch;
  readonly operator: OperatorPolicy;
}

// A provider's document is a few hundred bytes of JSON; a larger answer is not one.
const MAX_DISCOVERY_BYTES = 65_536;
const USER_URL = { kind: "user_url" } as const;

const document = z.object({
  issuer: z.string().max(512),
  authorization_endpoint: z.string().max(2048),
  token_endpoint: z.string().max(2048),
  jwks_uri: z.string().max(2048),
  userinfo_endpoint: z.string().max(2048).optional(),
  authorization_response_iss_parameter_supported: z.boolean().optional(),
  scopes_supported: z.array(z.string().max(128)).max(200).optional(),
  token_endpoint_auth_methods_supported: z.array(z.string().max(64)).max(20).optional(),
});

/** Whether the guard would let the operator's policy reach this address; the answer says nothing about the host. */
function allowed(url: string, operator: OperatorPolicy): boolean {
  try {
    checkUrl(url, USER_URL, operator);
    return true;
  } catch (error) {
    if (error instanceof EgressError) return false;
    throw error;
  }
}

async function readDocument(url: string, fetchWith: typeof fetch) {
  let answer: Response;
  try {
    answer = await fetchWith(url, {
      method: "GET",
      headers: { accept: "application/json" },
      redirect: "manual",
    });
  } catch (error) {
    if (isPolicyRefusal(error)) throw new SsoRefusal("endpoint_refused");
    throw error;
  }
  if (answer.status >= 300 && answer.status < 400) throw new SsoRefusal("redirect_refused");
  if (answer.status !== 200) throw new SsoRefusal("document_invalid");
  const bytes = new Uint8Array(await answer.arrayBuffer());
  if (bytes.length > MAX_DISCOVERY_BYTES) throw new SsoRefusal("too_large");
  return bytes;
}

function parse(bytes: Uint8Array): z.infer<typeof document> {
  let raw: unknown;
  try {
    raw = JSON.parse(new TextDecoder().decode(bytes));
  } catch (error) {
    if (error instanceof SyntaxError) throw new SsoRefusal("document_invalid");
    throw error;
  }
  const parsed = document.safeParse(raw);
  if (!parsed.success) throw new SsoRefusal("document_invalid");
  return parsed.data;
}

const basicOnly = (methods: readonly string[] | undefined): boolean =>
  methods !== undefined && !methods.includes("client_secret_post") && methods.includes("client_secret_basic");

const isHttps = (value: string): boolean => URL.canParse(value) && new URL(value).protocol === "https:";

/**
 * Reads the provider's discovery document: the issuer in it must be the one asked for, the authorization endpoint
 * and every address we call (token, keys, user info) must be https and one the egress guard lets through.
 */
export async function discover({ issuer, fetch: fetchWith, operator }: DiscoverInput): Promise<Discovery> {
  const base = issuer.replace(/\/+$/, "");
  const url = `${base}/.well-known/openid-configuration`;
  if (!allowed(url, operator)) throw new SsoRefusal("endpoint_refused");
  const doc = parse(await readDocument(url, fetchWith));
  if (doc.issuer !== issuer) throw new SsoRefusal("issuer_mismatch");
  const called = [
    doc.token_endpoint,
    doc.jwks_uri,
    ...(doc.userinfo_endpoint ? [doc.userinfo_endpoint] : []),
  ];
  if (![doc.authorization_endpoint, ...called].every(isHttps)) throw new SsoRefusal("endpoint_not_https");
  if (!called.every((endpoint) => allowed(endpoint, operator))) throw new SsoRefusal("endpoint_refused");
  return {
    issuer: doc.issuer,
    authorizationEndpoint: doc.authorization_endpoint,
    tokenEndpoint: doc.token_endpoint,
    jwksUri: doc.jwks_uri,
    ...(doc.userinfo_endpoint === undefined ? {} : { userinfoEndpoint: doc.userinfo_endpoint }),
    responseIssuerAdvertised: doc.authorization_response_iss_parameter_supported === true,
    offlineAccess: doc.scopes_supported?.includes("offline_access") === true,
    tokenAuthBasicOnly: basicOnly(doc.token_endpoint_auth_methods_supported),
  };
}

export interface DiscoveryCache {
  /** The document for one configuration; an entry made for another issuer is never served. */
  resolve(key: string, issuer: string, load: () => Promise<Discovery>): Promise<Discovery>;
  readonly size: number;
}

interface Entry {
  readonly issuer: string;
  readonly found: Discovery;
  readonly at: number;
}

export function createDiscoveryCache(options: {
  readonly maxEntries: number;
  readonly ttlMs: number;
  readonly now: () => number;
}): DiscoveryCache {
  const entries = new Map<string, Entry>();
  return {
    get size() {
      return entries.size;
    },
    async resolve(key, issuer, load) {
      const held = entries.get(key);
      if (held && held.issuer === issuer && options.now() - held.at < options.ttlMs) return held.found;
      const found = await load();
      entries.delete(key);
      entries.set(key, { issuer, found, at: options.now() });
      while (entries.size > options.maxEntries) {
        const oldest = entries.keys().next().value;
        if (oldest === undefined) break;
        entries.delete(oldest);
      }
      return found;
    },
  };
}
