import type { MiddlewareHandler } from "hono";
import { Refusal } from "../../errors/refusal.js";
import type { AppEnv } from "../../routes/define-route.js";

export interface Deprecation {
  readonly deprecatedAt: string;
  readonly sunsetAt: string;
  readonly replacement: string;
  /** The migration guide the `Link` header points to. */
  readonly guideUrl: string;
}

/** What a request log row says about the route it called. */
export function loggedDeprecation(
  routes: readonly {
    readonly method: string;
    readonly documentPath: string;
    readonly deprecation?: Deprecation;
  }[],
  method: string,
  route: string,
): { readonly sunset: string; readonly replacement: string } | undefined {
  const declared = routes.find((one) => one.method === method && one.documentPath === route)?.deprecation;
  return declared && { sunset: declared.sunsetAt, replacement: declared.replacement };
}

/** Marks every answer of a deprecated route (RFC 9745, RFC 8594), and ends the route at its sunset. */
export function markDeprecated(declared: Deprecation, now: () => number): MiddlewareHandler<AppEnv> {
  const headers = {
    Deprecation: `@${Math.floor(Date.parse(declared.deprecatedAt) / 1000)}`,
    Sunset: new Date(declared.sunsetAt).toUTCString(),
    Link: `<${declared.guideUrl}>; rel="deprecation"`,
  };
  const sunset = Date.parse(declared.sunsetAt);
  return async (c, next) => {
    if (now() >= sunset) {
      for (const [name, value] of Object.entries(headers)) c.header(name, value);
      throw new Refusal("route_sunset", "the route is past its sunset", {
        details: { replacement: declared.replacement },
      });
    }
    await next();
    for (const [name, value] of Object.entries(headers)) c.res.headers.set(name, value);
  };
}
