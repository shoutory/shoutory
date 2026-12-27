import { APP_SCOPES, SCOPES, type Scope } from "@shoutory/core/authz/scopes";
import type { AppPool } from "@shoutory/db/pool";
import { Refusal } from "../../errors/refusal.js";
import {
  type Challenges,
  createKeyResolver,
  type KeyDigests,
  type ResolvedKey,
  requireConfirmed,
  SCHEME,
} from "../api-key.js";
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
  readonly confirmed: boolean;
}

const granted = (scopes: readonly string[]): Scope[] => SCOPES.filter((scope) => scopes.includes(scope));
// A grant is read without what only a key holds, whenever it was made.
const grantedToApp = (scopes: readonly string[]): Scope[] =>
  APP_SCOPES.filter((scope) => scopes.includes(scope));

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
  confirmedOnly: boolean,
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
  requireConfirmed(confirmedOnly, row.confirmed);
  if (row.outcome === "no_grant" || row.grant_id === null) {
    throw new Refusal("forbidden", "the token has no grant in this workspace");
  }
  const scopes = grantedToApp(row.scopes);
  return { kind: "oauth_client", keyId: row.grant_id, creatorId: row.user_id, scopes };
}

/** A credential that is live whatever workspace a request names. */
export type Door =
  | { readonly kind: "api_key"; readonly key: ResolvedKey }
  | { readonly kind: "oauth_client"; readonly tokenHash: string; readonly userId: string };

interface LiveRow {
  readonly user_id: string;
  readonly resources: string[] | null;
  readonly confirmed: boolean;
}

/** What a credential reaches: one entry per workspace it can enter now. */
export interface GrantedWorkspace {
  readonly workspaceId: string;
  readonly name: string;
  /** Set for an API key only; a grant is named after its person. */
  readonly keyName?: string;
  readonly key: ResolvedKey;
}

export interface DoorResolver {
  (headers: Headers): Promise<Door>;
  /** The workspaces a live credential reaches, each with the key that acts there. */
  workspacesOf(door: Door): Promise<GrantedWorkspace[]>;
  /** Notes that a connected app called a workspace; a key's last use is written where the key is resolved. */
  markUsed(door: Door, workspaceId: string): Promise<void>;
}

interface KeyReachRow {
  readonly workspace_id: string;
  readonly workspace_name: string;
  readonly key_name: string;
  readonly scopes: string[];
}

interface GrantRow {
  readonly workspace_id: string;
  readonly workspace_name: string;
  readonly grant_id: string;
  readonly scopes: string[];
}

const DOORS = { api: "/api/v1", mcp: "/mcp" } as const;

/** A live API key, or a live access token of the given audience, with no workspace named. */
export function createDoorResolver(
  pool: AppPool,
  digests: KeyDigests,
  origin: string,
  surface: keyof typeof DOORS,
  confirmedOnly: boolean,
): DoorResolver {
  const apiKey = createKeyResolver(pool, digests, confirmedOnly);
  const challenges = challengesOf(origin, DOORS[surface]);
  const audience = audiencesOf(origin)[surface];
  const dead = () =>
    new Refusal("unauthenticated", "the token is not live", { challenge: challenges.invalid });
  const door = async (headers: Headers): Promise<Door> => {
    const credential = SCHEME.exec(headers.get("authorization") ?? "")?.[1]?.trim() ?? "";
    if (!credential.startsWith(ACCESS_PREFIX))
      return { kind: "api_key", key: await apiKey(headers, challenges) };
    const tokenHash = accessTokenHash(credential);
    if (tokenHash === undefined) throw dead();
    const found = await pool.query<LiveRow>("SELECT * FROM app.oauth_token_live($1)", [tokenHash]);
    const live = found.rows[0];
    if (!live?.resources?.includes(audience)) throw dead();
    requireConfirmed(confirmedOnly, live.confirmed);
    return { kind: "oauth_client", tokenHash, userId: live.user_id };
  };
  door.workspacesOf = async (live: Door): Promise<GrantedWorkspace[]> => {
    if (live.kind === "api_key") {
      const spaces = await pool.query<KeyReachRow>("SELECT * FROM app.api_key_workspaces_of($1)", [
        live.key.keyId,
      ]);
      return spaces.rows.map((row) => ({
        workspaceId: row.workspace_id,
        name: row.workspace_name,
        keyName: row.key_name,
        key: { ...live.key, scopes: granted(row.scopes) },
      }));
    }
    const grants = await pool.query<GrantRow>("SELECT * FROM app.oauth_grant_workspaces($1)", [
      live.tokenHash,
    ]);
    return grants.rows.map((row) => ({
      workspaceId: row.workspace_id,
      name: row.workspace_name,
      key: {
        kind: "oauth_client",
        keyId: row.grant_id,
        creatorId: live.userId,
        scopes: grantedToApp(row.scopes),
      },
    }));
  };
  door.markUsed = async (live: Door, workspaceId: string): Promise<void> => {
    if (live.kind === "oauth_client")
      await pool.query("SELECT app.oauth_grant_used($1, $2)", [live.tokenHash, workspaceId]);
  };
  return door;
}

/** The one place a bearer credential is read: an OAuth access token by its prefix, anything else as an API key. */
export function createBearerResolver(
  pool: AppPool,
  digests: KeyDigests,
  origin: string,
  confirmedOnly: boolean,
): BearerResolver {
  const apiKey = createKeyResolver(pool, digests, confirmedOnly);
  return (headers, target) => {
    const challenges = challengesOf(origin, target.path);
    const credential = SCHEME.exec(headers.get("authorization") ?? "")?.[1]?.trim() ?? "";
    return credential.startsWith(ACCESS_PREFIX)
      ? resolveToken(pool, origin, credential, target, challenges, confirmedOnly)
      : apiKey(headers, challenges, target.workspaceId);
  };
}
