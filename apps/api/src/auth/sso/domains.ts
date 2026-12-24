import { isIP } from "node:net";
import { domainToASCII } from "node:url";
import type { SealedSecret } from "@shoutory/core/crypto";
import { pepperDigest, pepperVersion } from "@shoutory/core/crypto/digest";
import { EgressError } from "@shoutory/provider-sdk/egress/errors";
import { SsoRefusal } from "./refusal.js";

const MAX_DOMAIN = 253;
const MAX_ADDRESS = 254;
const FOLDED = /^[a-z0-9-]+(\.[a-z0-9-]+)+$/;

/** Lower case, punycode, no trailing dot; undefined for anything that is not a plain host name. */
export function foldDomain(input: string): string | undefined {
  // The URL parser stops a host at these, so a path or a user name would otherwise fold to the host in front of it.
  if (/[\s/@?#:\\]/.test(input)) return undefined;
  const bare = input.endsWith(".") ? input.slice(0, -1) : input;
  const folded = domainToASCII(bare);
  if (folded === "" || folded.length > MAX_DOMAIN || !FOLDED.test(folded) || isIP(folded) > 0)
    return undefined;
  // A name whose last label is only digits is an address in another spelling.
  return /^\d+$/.test(folded.slice(folded.lastIndexOf(".") + 1)) ? undefined : folded;
}

/** The folded domain of an address with exactly one `@`, no quote or space in the local part, at most 254 characters. */
export function emailDomain(email: string): string | undefined {
  const parts = email.split("@");
  const [local, host] = parts;
  if (parts.length !== 2 || email.length > MAX_ADDRESS || !local || host === undefined) return undefined;
  if (/["\s]/.test(local)) return undefined;
  return foldDomain(host);
}

/** The address with its domain folded, which is the form the database compares; undefined when it has no usable domain. */
export function foldedAddress(email: string): string | undefined {
  const domain = emailDomain(email);
  return domain === undefined ? undefined : `${email.slice(0, email.indexOf("@"))}@${domain}`;
}

export const challengeName = (domain: string): string => `_shoutory-challenge.${domain}`;

/** The record a domain publishes to prove it: the same value every time, so a check needs no stored token. */
export const challengeValue = (pepper: SealedSecret, organizationId: string, domain: string): string =>
  `shoutory-verification=${pepperDigest(pepper, "sso_domain", `${organizationId}:${domain}`)}`;

/**
 * Whether the domain publishes one of the accepted challenge values exactly, as one of the records on its challenge
 * name. A name with no record is not verified; a resolver answer over its cap is a failure of its own and never "not
 * verified".
 */
export async function domainVerified(input: {
  readonly domain: string;
  readonly token: string;
  readonly resolveTxt: (name: string) => Promise<string[]>;
}): Promise<boolean> {
  try {
    const records = await input.resolveTxt(challengeName(input.domain));
    return records.includes(input.token);
  } catch (error) {
    if (!(error instanceof EgressError)) throw error;
    if (error.class === "size_exceeded") throw new SsoRefusal("too_large");
    // The resolver reads a missing name or record as an empty answer, so any failure left is a failed look.
    throw new SsoRefusal("lookup_failed");
  }
}

/**
 * The name of the pepper whose challenge value the domain publishes, or undefined where it publishes none. A record
 * published before a pepper change still proves the domain, so the peppers are asked in order, over one look-up.
 */
export async function provingPepper(input: {
  readonly organizationId: string;
  readonly domain: string;
  /** The one in use first, then those used before. */
  readonly peppers: readonly SealedSecret[];
  readonly resolveTxt: (name: string) => Promise<string[]>;
}): Promise<string | undefined> {
  let answer: Promise<string[]> | undefined;
  const resolveTxt = (name: string) => {
    answer ??= input.resolveTxt(name);
    return answer;
  };
  for (const pepper of input.peppers) {
    const token = challengeValue(pepper, input.organizationId, input.domain);
    if (await domainVerified({ domain: input.domain, token, resolveTxt })) return pepperVersion(pepper);
  }
  return undefined;
}
