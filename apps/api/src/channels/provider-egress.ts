import { egressFetch } from "@shoutory/provider-sdk/egress";
import { fetchOf } from "@shoutory/provider-sdk/egress/fetch-adapter";
import { type OperatorPolicy, requestPolicyOf } from "@shoutory/provider-sdk/egress/policy";
import type { Manifest } from "@shoutory/provider-sdk/manifest";
import { refuseEgress } from "../jobs/ledger/held.js";

/** The client of one provider call: held to that provider's hosts by the operator's policy, or refused outright. */
export function providerEgress(operator: OperatorPolicy) {
  return (manifest: Manifest, instanceHost?: string): typeof fetch => {
    const request = requestPolicyOf(manifest, instanceHost);
    if (request === undefined) return refuseEgress();
    // The worker bounds each call by its own deadline; this is the longest the transport may take for one.
    const timeoutMs = (manifest.uploadTimeoutSeconds ?? manifest.callTimeoutSeconds) * 1000;
    return fetchOf((req) => egressFetch(req, { request, operator }), { timeoutMs });
  };
}
