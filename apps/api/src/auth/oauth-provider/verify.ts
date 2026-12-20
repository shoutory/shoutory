import { SCOPES, type Scope } from "@shoutory/core/authz/scopes";
import type { AppPool } from "@shoutory/db/pool";
import { Refusal } from "../../errors/refusal.js";
import { type Challenges, createKeyResolver, type ResolvedKey, SCHEME } from "../api-key.js";
import { audiencesOf } from "./provider.js";
import { ACCESS_PREFIX, accessTokenHash } from "./tokens.js";

/** What a bearer request is about: its path picks the audience, its route parameter the workspace. */
interface BearerTarget {
  readonly path: string;
  readonly workspaceId: string | undefined;
}
export type BearerResolver = (headers: Headers, target: BearerTarget) => Promise<ResolvedKey>;

// One fixed map from the path prefix of a route to the audience its tokens are issued for.
const AUDIENCE_PREFIXES = ["/api/v1", "/mcp"] as const;

function prefixOf(path: string): (typeof AUDIENCE_PREFIXES)[number] {
  const found = AUDIENCE_PREFIXES.find((prefix) => path === prefix || path.startsWith(`${prefix}/`));
  if (found === undefined) throw new Error(`no audience for the bearer route ${path}`);
  return found;
}

/** The 401 challenges of a route, pointing a client at the metadata of the audience it needs a token for. */
export function challengesOf(origin: string, path: string): Challenges {
  const metadata = `resource_metadata="${origin}/.well-known/oauth-protected-resource${prefixOf(path)}"`;
  return { none: `Bearer ${metadata}`, invalid: `Bearer error="invalid_token", ${metadata}` };
}

interface AccessRow {
  readonly outcome: "ok" | "no_grant" | "member_gone";
  readonly user_id: string;
  readonly grant_id: string | null;
  readonly scopes: string[];
  readonly resources: string[] | null;
}

const granted = (scopes: readonly string[]): Scope[] => SCOPES.filter((scope) => scopes.includes(scope));

/**
 * A token that matched and is live is a grant for this workspace: a token with no live grant here is refused as a
 * member's choice (403), a removed or suspended member as a dead credential (401). Every refusal of a dead or foreign
 * token is one answer, so nothing says which of them it was.
 */
async function resolveToken(
  pool: AppPool,
  origin: string,
  token: string,
  target: BearerTarget,
  challenges: Challenges,
): Promise<ResolvedKey> {
  const dead = new Refusal("unauthenticated", "the token is not live", { challenge: challenges.invalid });
  const hash = accessTokenHash(token);
  if (hash === undefined || target.workspaceId === undefined) throw dead;
  const found = await pool.query<AccessRow>("SELECT * FROM app.oauth_access($1, $2)", [
    hash,
    target.workspaceId,
  ]);
  const row = found.rows[0];
  const audience = audiencesOf(origin)[prefixOf(target.path) === "/mcp" ? "mcp" : "api"];
  if (row === undefined || !row.resources?.includes(audience) || row.outcome === "member_gone") throw dead;
  if (row.outcome === "no_grant" || row.grant_id === null) {
    throw new Refusal("forbidden", "the token has no grant in this workspace");
  }
  return { kind: "oauth_client", keyId: row.grant_id, creatorId: row.user_id, scopes: granted(row.scopes) };
}

/** The one place a bearer credential is read: an OAuth access token by its prefix, anything else as an API key. */
export function createBearerResolver(
  pool: AppPool,
  digest: (secret: string) => Buffer,
  origin: string,
): BearerResolver {
  const apiKey = createKeyResolver(pool, digest);
  return (headers, target) => {
    const challenges = challengesOf(origin, target.path);
    const credential = SCHEME.exec(headers.get("authorization") ?? "")?.[1]?.trim() ?? "";
    return credential.startsWith(ACCESS_PREFIX)
      ? resolveToken(pool, origin, credential, target, challenges)
      : apiKey(headers, challenges);
  };
}
