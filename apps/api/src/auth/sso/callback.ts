import { cutByCodePoint } from "@shoutory/core/names/clean-name";
import { emailAddress } from "../paths.js";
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

const isTrue = (value: unknown) => value === true || value === "true";
// Microsoft Entra ID sends no email_verified. Its optional claim xms_edov says the domain of the address is verified
// in the home tenant (https://learn.microsoft.com/en-us/entra/identity-platform/optional-claims-reference, read
// 2026-12-08), and it counts only from a Microsoft v2.0 issuer of one tenant.
const ENTRA_ISSUER =
  /^https:\/\/login\.microsoftonline\.com\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/v2\.0$/;

function emailVouched(claims: IdTokenClaims): boolean {
  if (isTrue(claims.email_verified)) return true;
  return ENTRA_ISSUER.test(claims.iss) && isTrue(claims.xms_edov);
}

/**
 * What a verified id token says about the person. The address counts only when the provider vouches for it: the
 * email_verified claim as the boolean true or the string "true" (some providers send a string), or, from a Microsoft
 * Entra issuer, xms_edov the same way. A number or a missing claim is not a yes; a groups claim that is too large,
 * not a list of names, or left for a later call fails closed.
 */
export function readIdentity(claims: IdTokenClaims, groupsClaim: string): SsoIdentity {
  if (!emailVouched(claims) || typeof claims.email !== "string" || claims.email === "") {
    throw new SsoRefusal("email_unverified");
  }
  const address = emailAddress.safeParse(claims.email);
  if (!address.success) throw new SsoRefusal("email_invalid");
  const name = typeof claims.name === "string" ? cutByCodePoint(claims.name, MAX_NAME) : "";
  return { sub: claims.sub, email: address.data.toLowerCase(), name, groups: groupsOf(claims, groupsClaim) };
}
