/** `portal` is a route that serves a client of an agency; every other route is `app`. */
export type RouteClass = "app" | "portal";

/**
 * The one place that decides which origins may act on this server and which address a link points to.
 * `linkBase` reads only memory, so it is safe inside a database transaction.
 *
 * The portal class must also allow the app origin: a connect link stays on the app base. A check on the Host is the
 * caller's: it turns the Host into an origin and asks `isAllowed`, as the MCP endpoint does.
 */
export interface OriginPolicy {
  isAllowed(origin: string, routeClass: RouteClass): Promise<boolean>;
  linkBase(kind: RouteClass, scope: { readonly organizationId: string }): string;
}

/** The policy with no custom domains: exactly the public origin, on both route classes. */
export function defaultOriginPolicy(publicOrigin: string): OriginPolicy {
  return {
    isAllowed: async (origin) => origin === publicOrigin,
    linkBase: () => publicOrigin,
  };
}

const POLICY_DEADLINE_MS = 2000;

/** Asks the policy; a policy that throws or answers after the deadline rejects, so it is never read as an allow. */
export async function isAllowedInTime(
  policy: OriginPolicy,
  origin: string,
  routeClass: RouteClass,
): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () => reject(new Error("the origin policy did not answer in time")),
      POLICY_DEADLINE_MS,
    );
  });
  try {
    return await Promise.race([policy.isAllowed(origin, routeClass), late]);
  } finally {
    clearTimeout(timer);
  }
}
