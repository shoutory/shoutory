import type { FetchFor } from "@shoutory/ai/key-use";
import { isBlockedAddress } from "@shoutory/core/net";
import type { EgressPolicy } from "@shoutory/provider-sdk/egress";
import { fetchOf } from "@shoutory/provider-sdk/egress/fetch-adapter";
import { checkUrl, type OperatorPolicy } from "@shoutory/provider-sdk/egress/policy";
import type { AiOptions } from "./options.js";

// Where an AI request may go. A listed local server is the one place that gains a port or a scheme, and only here.

export interface AiCallLimits {
  readonly timeoutMs: number;
  readonly maxBytes: number;
}

// The client keeps one connection pool for each policy object, so each listed origin gets one object and keeps it.
const listedPolicies = new WeakMap<OperatorPolicy, Map<string, OperatorPolicy>>();

function listedPolicy(operator: OperatorPolicy, base: URL): OperatorPolicy {
  const known = listedPolicies.get(operator) ?? new Map<string, OperatorPolicy>();
  listedPolicies.set(operator, known);
  const held = known.get(base.origin) ?? {
    ...operator,
    ports: [Number(base.port || (base.protocol === "http:" ? 80 : 443))],
    schemes: [base.protocol],
    // Only a private address inside the operator's ranges: never a public one, which over http would carry a key in
    // the clear.
    allows: (address: string) => operator.allows(address) && isBlockedAddress(address),
  };
  known.set(base.origin, held);
  return held;
}

function policyOf(ai: AiOptions, base: URL): EgressPolicy {
  const operator = ai.localServers.includes(base.origin) ? listedPolicy(ai.operator, base) : ai.operator;
  return { request: { kind: "instance", host: base.hostname.replace(/^\[|\]$/g, "") }, operator };
}

/** Refuses, at save, an address no call could reach; a name is judged again by the lookup of every call. */
export function checkServerUrl(ai: AiOptions, base: URL): URL {
  const { request, operator } = policyOf(ai, base);
  return checkUrl(base.href, request, operator);
}

const otherOrigin = () =>
  new TypeError("fetch failed", { cause: { code: "ECONNREFUSED", egress: "host_not_allowed" } });

/** The `fetch` of one call: the scheme, host and port of `base` and nothing else, with no redirect. */
export const aiFetchFor =
  (ai: AiOptions, limits: AiCallLimits): FetchFor =>
  (base) => {
    const policy = policyOf(ai, base);
    const out = fetchOf((request) => ai.egress(request, policy), { followRedirects: false, ...limits });
    return async (input, init) => {
      const asked = new URL(input instanceof Request ? input.url : input);
      if (asked.origin !== base.origin) throw otherOrigin();
      return out(input, init);
    };
  };
