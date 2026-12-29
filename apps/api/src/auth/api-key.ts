import { createHash, createHmac, randomBytes } from "node:crypto";
import type { Scope } from "@shoutory/core/authz/scopes";
import type { SealedSecret } from "@shoutory/core/crypto";
import type { AppPool } from "@shoutory/db/pool";
import { z } from "zod";
import { Refusal } from "../errors/refusal.js";

// shy_<public id: 16 base32 characters>_<secret: 43 base64url characters, 256 bits><checksum: 6 characters of the text
// before it>. The checksum lets a secret scanner and the parser tell a key from random text without any lookup.
const PREFIX = "shy_";
const ID_LENGTH = 16;
const SECRET_LENGTH = 43;
const CHECKSUM_LENGTH = 6;
const KEY_LENGTH = PREFIX.length + ID_LENGTH + 1 + SECRET_LENGTH + CHECKSUM_LENGTH;
const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

/** The pattern a secret scanner registers; the parser adds the checksum test. */
export const API_KEY_PATTERN = /^shy_[A-Z2-7]{16}_[A-Za-z0-9_-]{49}$/;

function base32(bytes: Buffer): string {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  return out;
}

const checksumOf = (text: string): string =>
  createHash("sha256").update(text).digest("base64url").slice(0, CHECKSUM_LENGTH);

export interface GeneratedApiKey {
  readonly key: string;
  readonly publicId: string;
  readonly secret: string;
}

export function generateApiKey(): GeneratedApiKey {
  const publicId = base32(randomBytes(10));
  const secret = randomBytes(32).toString("base64url");
  const body = `${PREFIX}${publicId}_${secret}`;
  return { key: `${body}${checksumOf(body)}`, publicId, secret };
}

/** The public id and secret of a well-formed key, or nothing; no database is reached before this answers. */
export function parseApiKey(text: string): { publicId: string; secret: string } | undefined {
  if (text.length !== KEY_LENGTH || !API_KEY_PATTERN.test(text)) return undefined;
  const body = text.slice(0, -CHECKSUM_LENGTH);
  if (checksumOf(body) !== text.slice(-CHECKSUM_LENGTH)) return undefined;
  const publicId = text.slice(PREFIX.length, PREFIX.length + ID_LENGTH);
  return { publicId, secret: body.slice(PREFIX.length + ID_LENGTH + 1) };
}

/** The bytes stored for a key and compared in SQL; a new pepper invalidates every key. */
export function keyDigest(pepper: SealedSecret, secret: string): Buffer {
  return createHmac("sha256", Buffer.from(pepper.expose())).update(`api_key:${secret}`).digest();
}

/**
 * A credential that matched and is live: who it acts for and what its scopes allow before the member's access narrows
 * it. For an API key the id is the key and the creator its owner; for an OAuth client the id is the grant and the
 * creator the member who gave it.
 */
export interface ResolvedKey {
  readonly kind: "api_key" | "oauth_client";
  readonly keyId: string;
  readonly creatorId: string;
  readonly scopes: readonly Scope[];
}

/** The `WWW-Authenticate` values of a bearer route's 401 (RFC 6750 section 3, RFC 9728 section 5.1). */
export interface Challenges {
  /** A request with no credential. */
  readonly none: string;
  /** A request with a credential the server cannot accept. */
  readonly invalid: string;
}

/** With a workspace named, the scopes are the ones the key holds there now. */
export type KeyResolver = (
  headers: Headers,
  challenges: Challenges,
  workspaceId?: string,
) => Promise<ResolvedKey>;

/** The scheme and the credential of an `Authorization` header: absent when the header is not a bearer one. */
export const SCHEME = /^Bearer(?:\s+(.*))?$/i;
const DEAD = {
  revoked: { code: "api_key_revoked", text: "the key is revoked" },
  expired: { code: "api_key_expired", text: "the key is expired" },
  inactive: { code: "api_key_inactive", text: "the key's maker has no access" },
} as const;

interface KeyRow {
  readonly key_id: string;
  readonly creator: string;
  readonly scopes: Scope[];
  readonly status: "active" | keyof typeof DEAD;
  readonly confirmed: boolean;
}

/**
 * With mail set, nothing acts for an account nobody confirmed, as no session does: whoever confirms the address takes
 * the account over. `confirmedOnly` says whether mail is set.
 */
export function requireConfirmed(confirmedOnly: boolean, confirmed: boolean): void {
  if (confirmedOnly && !confirmed) {
    throw new Refusal("email_not_verified", "the account of this credential has not confirmed its address");
  }
}

/** What a secret may be stored as: under the pepper in use first, then under each previous one. */
export type KeyDigests = (secret: string) => readonly Buffer[];

// A key found under a previous pepper is stored under the current one, so it outlives that pepper.
async function keyRow(
  pool: AppPool,
  digests: readonly Buffer[],
  publicId: string,
  workspaceId: string | null,
): Promise<KeyRow | undefined> {
  const [current] = digests;
  for (const digest of digests) {
    const found = await pool.query<KeyRow>("SELECT * FROM app.lookup_api_key($1, $2, $3)", [
      publicId,
      digest,
      workspaceId,
    ]);
    const row = found.rows[0];
    if (row === undefined) continue;
    if (digest !== current)
      await pool.query("SELECT app.api_key_rehash($1, $2, $3)", [publicId, digest, current]);
    return row;
  }
  return undefined;
}

/**
 * Reads the key of a request from its `Authorization: Bearer` header and nowhere else, and asks the database about it only
 * when it is well formed. An unknown key and a wrong secret are one answer; a revoked, expired or inactive key is named
 * only after its secret matched.
 */
export function createKeyResolver(pool: AppPool, digests: KeyDigests, confirmedOnly: boolean): KeyResolver {
  return async (headers, { none, invalid }, workspaceId) => {
    const header = headers.get("authorization");
    if (header === null) throw new Refusal("unauthenticated", "no credential", { challenge: none });
    const token = SCHEME.exec(header);
    if (token === null) throw new Refusal("unauthenticated", "not a bearer credential", { challenge: none });
    const parsed = parseApiKey((token[1] ?? "").trim());
    if (parsed === undefined) throw new Refusal("unauthenticated", "malformed key", { challenge: invalid });
    // Anything else is no workspace's id; the route's own parameter check answers it.
    const space = z.guid().safeParse(workspaceId).data ?? null;
    const row = await keyRow(pool, digests(parsed.secret), parsed.publicId, space);
    if (row === undefined) throw new Refusal("unauthenticated", "unknown key", { challenge: invalid });
    if (row.status !== "active") {
      const { code, text } = DEAD[row.status];
      throw new Refusal(code, text, { challenge: invalid });
    }
    requireConfirmed(confirmedOnly, row.confirmed);
    return { kind: "api_key", keyId: row.key_id, creatorId: row.creator, scopes: row.scopes };
  };
}
