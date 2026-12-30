import type { EgressPolicy, EgressRequest, EgressResponse } from "@shoutory/provider-sdk/egress";
import type { OperatorPolicy } from "@shoutory/provider-sdk/egress/policy";

export interface AiOptions {
  /** The one way an AI request leaves; the route binds it to the host of the call. */
  readonly egress: (request: EgressRequest, policy: EgressPolicy) => Promise<EgressResponse>;
  readonly operator: OperatorPolicy;
  /** The exact origins of the operator's own model servers. */
  readonly localServers: readonly string[];
}
