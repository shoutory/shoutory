import type { IdTokenClaims } from "./id-token.js";
import { SsoRefusal } from "./refusal.js";

export interface SsoIdentity {
  readonly sub: string;
  readonly email: string;
  readonly name: string;
  readonly groups: readonly string[];
}

const MAX_GROUPS = 100;
const MAX_GROUPS_BYTES = 8192;
const MAX_NAME = 200;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

// The provider left the groups out of the token and says where to ask for them: we never ask, so we cannot know them.
function overage(claims: IdTokenClaims, claim: string): boolean {
  const names = claims._claim_names;
  return (isObject(names) && claim in names) || claims.hasgroups === true;
}

function groupsOf(claims: IdTokenClaims, claim: string): readonly string[] {
  if (overage(claims, claim)) throw new SsoRefusal("groups_overage");
  const value = claims[claim];
  if (value === undefined) return [];
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string")) {
    throw new SsoRefusal("groups_invalid");
  }
  if (value.length > MAX_GROUPS) throw new SsoRefusal("groups_too_many");
  if (Buffer.byteLength(JSON.stringify(value)) > MAX_GROUPS_BYTES) throw new SsoRefusal("groups_too_large");
  return value;
}

/**
 * What a verified id token says about the person. The address counts only when the provider vouches for it with the
 * boolean true (a string, a number or a missing claim is not a yes); a groups claim that is too large, not a list of
 * names, or left for a later call fails closed.
 */
export function readIdentity(claims: IdTokenClaims, groupsClaim: string): SsoIdentity {
  if (claims.email_verified !== true || typeof claims.email !== "string" || claims.email === "") {
    throw new SsoRefusal("email_unverified");
  }
  const name = typeof claims.name === "string" ? claims.name.slice(0, MAX_NAME) : "";
  return { sub: claims.sub, email: claims.email.toLowerCase(), name, groups: groupsOf(claims, groupsClaim) };
}
