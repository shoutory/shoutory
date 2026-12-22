import { isAllowedInTime, type OriginPolicy, type RouteClass } from "@shoutory/core/http/origin-policy";
import { Refusal } from "../errors/refusal.js";

/** Asks the policy within its deadline; a policy that throws or answers late is a 503, never an allow. */
export async function originAllowed(
  policy: OriginPolicy,
  origin: string,
  routeClass: RouteClass,
): Promise<boolean> {
  try {
    return await isAllowedInTime(policy, origin, routeClass);
  } catch (error) {
    throw new Refusal("service_unavailable", "the origin policy could not answer", { cause: error });
  }
}

/** The base of a link for one organization; it reads memory only, so it may run inside a transaction. */
export function linkBaseOf(policy: OriginPolicy, kind: RouteClass, organizationId: string): string {
  try {
    return policy.linkBase(kind, { organizationId });
  } catch (error) {
    throw new Refusal("service_unavailable", "the origin policy has no link base", { cause: error });
  }
}
