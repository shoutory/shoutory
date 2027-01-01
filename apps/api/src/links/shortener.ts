import {
  type Aad,
  EnvelopeError,
  FORMAT_VERSION,
  open,
  type SealedSecret,
  type StoredSecret,
} from "@shoutory/core/crypto";
import type { KeyProvider } from "@shoutory/core/keys";
import {
  pathSegments,
  readPath,
  SHORTENER_LIMITS,
  type ShortenerAuthHeader,
  shortenerAuth,
  shortUrlOf,
} from "@shoutory/core/links";
import type { TenantTx } from "@shoutory/db/context";
import type { EgressRequest, EgressResponse } from "@shoutory/provider-sdk/egress";
import { EgressError } from "@shoutory/provider-sdk/egress/errors";
import { z } from "zod";
import type { Logger } from "../logging/logger.js";

// The one generic shortener: `POST {endpoint}` with the long URL in a JSON field, the key in one header, and the short
// URL read from a dot path of the JSON answer. The endpoint is a member-chosen URL, so it is reached only through the
// egress client under the operator policy; the key is opened per call and never leaves this module as plain text.

export type ShortenerFetch = (request: EgressRequest) => Promise<EgressResponse>;

type Verdict = "ok" | "key_refused" | "bad_status" | "bad_path" | "timeout" | "refused";

export interface ShortenerConfig {
  readonly id: string;
  readonly endpoint: string;
  readonly urlField: string;
  readonly authHeader: ShortenerAuthHeader;
  readonly path: readonly string[];
  readonly key: SealedSecret;
}

export const shortenerKeyAad = (workspaceId: string, configId: string, generation: number): Aad => ({
  formatVersion: FORMAT_VERSION,
  scopeId: workspaceId,
  ownerId: configId,
  credentialKind: "shortener_key",
  generation,
});

const bytes = z.instanceof(Buffer);
const keyRowSchema = z.object({
  id: z.uuid(),
  generation: z.number().int(),
  endpoint: z.string(),
  url_field: z.string(),
  auth_header: z.enum(["authorization", "x-api-key"]),
  response_path: z.string(),
  key_format_version: z.number().int(),
  key_key_id: z.string(),
  key_iv: bytes,
  key_ciphertext: bytes,
  key_auth_tag: bytes,
  key_wrap_iv: bytes,
  key_wrap_tag: bytes,
  key_wrapped_dek: bytes,
  salt: bytes.nullable(),
});

const storedOf = (row: z.infer<typeof keyRowSchema>): StoredSecret => ({
  formatVersion: row.key_format_version,
  keyId: row.key_key_id,
  iv: row.key_iv,
  ciphertext: row.key_ciphertext,
  tag: row.key_auth_tag,
  wrapIv: row.key_wrap_iv,
  wrapTag: row.key_wrap_tag,
  wrappedDek: row.key_wrapped_dek,
});

/**
 * The workspace's config with its key opened in memory. `none` is no shortener. `unusable` is a config whose key or
 * path cannot be used (a retired key, a missing salt): a failure of the shortener that the post answers with a warning,
 * never the same as having no shortener. `cause` names the class only.
 */
export type OpenedShortener =
  | { readonly state: "none" }
  | { readonly state: "unusable"; readonly cause: "missing_salt" | "bad_path" | "key_open" }
  | { readonly state: "ready"; readonly config: ShortenerConfig };

export async function openShortener(
  tx: TenantTx,
  keys: KeyProvider,
  workspaceId: string,
): Promise<OpenedShortener> {
  const found = await tx.query("SELECT * FROM app.link_shortener_key_open($1)", [workspaceId]);
  if (found.rows.length === 0) return { state: "none" };
  const row = keyRowSchema.parse(found.rows[0]);
  const path = pathSegments(row.response_path);
  if (row.salt === null) return { state: "unusable", cause: "missing_salt" };
  if (path === null) return { state: "unusable", cause: "bad_path" };
  try {
    const key = open(storedOf(row), shortenerKeyAad(workspaceId, row.id, row.generation), keys, row.salt);
    const config = {
      id: row.id,
      endpoint: row.endpoint,
      urlField: row.url_field,
      authHeader: row.auth_header,
      path,
      key,
    };
    return { state: "ready", config };
  } catch (error) {
    if (error instanceof EnvelopeError) return { state: "unusable", cause: "key_open" };
    throw error;
  }
}

type Shortened =
  { readonly verdict: "ok"; readonly shortUrl: string } | { readonly verdict: Exclude<Verdict, "ok"> };

export interface CallOptions {
  readonly timeoutMs: number;
  readonly logger: Logger;
}

const hostClassOf = (endpoint: string) => (URL.parse(endpoint)?.hostname.match(/^[\d.]+$|:/) ? "ip" : "name");

const REFUSED_CLASSES: ReadonlySet<string> = new Set([
  "invalid_url",
  "blocked_url",
  "blocked_address",
  "host_not_allowed",
  "too_many_redirects",
  "redirect_refused",
]);

const decoder = new TextDecoder("utf-8", { fatal: false });

function pathValue(config: ShortenerConfig, response: EgressResponse): Shortened {
  if (response.status === 401 || response.status === 403) return { verdict: "key_refused" };
  if (response.status < 200 || response.status > 299) return { verdict: "bad_status" };
  let body: unknown;
  try {
    body = JSON.parse(decoder.decode(response.body));
  } catch {
    return { verdict: "bad_path" };
  }
  const shortUrl = shortUrlOf(readPath(body, config.path));
  return shortUrl === null ? { verdict: "bad_path" } : { verdict: "ok", shortUrl };
}

/**
 * One call. A failure of the shortener or of the way to it is a verdict, never the upstream body: a shortener that is
 * down must not stop a post. An address the egress policy refuses is `refused`; any other egress failure is `timeout`.
 * An error that is not an egress error is a defect and propagates. Each call logs the host class and the verdict only.
 */
export async function shortenUrl(
  config: ShortenerConfig,
  fetcher: ShortenerFetch,
  longUrl: string,
  options: CallOptions,
): Promise<Shortened> {
  const shortened = await callOnce(config, fetcher, longUrl, options.timeoutMs);
  options.logger.info(
    { hostClass: hostClassOf(config.endpoint), verdict: shortened.verdict },
    "shortener call",
  );
  return shortened;
}

async function callOnce(
  config: ShortenerConfig,
  fetcher: ShortenerFetch,
  longUrl: string,
  timeoutMs: number,
): Promise<Shortened> {
  let response: EgressResponse;
  try {
    response = await fetcher({
      url: config.endpoint,
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
        ...shortenerAuth(config.authHeader, config.key.expose()),
      },
      body: JSON.stringify({ [config.urlField]: longUrl }),
      timeoutMs,
      maxBytes: SHORTENER_LIMITS.responseBytes,
    });
  } catch (error) {
    if (!(error instanceof EgressError)) throw error;
    return { verdict: REFUSED_CLASSES.has(error.class) ? "refused" : "timeout" };
  }
  return pathValue(config, response);
}
