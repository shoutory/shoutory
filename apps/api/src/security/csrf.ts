import type { OriginPolicy, RouteClass } from "@shoutory/core/http/origin-policy";
import type { MiddlewareHandler } from "hono";
import { Refusal } from "../errors/refusal.js";
import { originAllowed } from "./origin-policy.js";

const SAFE_METHODS: ReadonlySet<string> = new Set(["GET", "HEAD", "OPTIONS"]);

// Follows the OWASP CSRF cheat sheet and MDN Sec-Fetch-Site. A route that authenticates by a bearer key reads no cookie
// and does not use this check; on every route that does, an Authorization header is no credential and no exemption.
// An Origin that is present is judged by the policy for the route's class, and a same-origin claim never rescues it;
// only a request with no Origin falls back to Sec-Fetch-Site.
export function csrf(policy: OriginPolicy, routeClass: RouteClass): MiddlewareHandler {
  return async (c, next) => {
    if (SAFE_METHODS.has(c.req.method)) return next();
    const site = c.req.header("sec-fetch-site");
    const origin = c.req.header("origin");
    // The client header is free to check, so a request without it never reaches the policy.
    const trusted =
      c.req.header("x-shoutory-client") === "web" &&
      (origin === undefined
        ? site === "same-origin"
        : (site === undefined || site === "same-origin") &&
          (await originAllowed(policy, origin, routeClass)));
    if (!trusted) throw new Refusal("csrf_rejected", "the request is not from the web client of this origin");
    return next();
  };
}
