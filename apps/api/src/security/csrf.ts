import type { MiddlewareHandler } from "hono";
import { Refusal } from "../errors/refusal.js";

const SAFE_METHODS: ReadonlySet<string> = new Set(["GET", "HEAD", "OPTIONS"]);

// Follows the OWASP CSRF cheat sheet and MDN Sec-Fetch-Site. A route that authenticates by a bearer key reads no cookie
// and does not use this check; on every route that does, an Authorization header is no credential and no exemption.
export function csrf(publicOrigin: string): MiddlewareHandler {
  return async (c, next) => {
    if (SAFE_METHODS.has(c.req.method)) return next();
    const site = c.req.header("sec-fetch-site");
    const sameOrigin =
      site === "same-origin" || (site === undefined && c.req.header("origin") === publicOrigin);
    if (!sameOrigin || c.req.header("x-shoutory-client") !== "web") {
      throw new Refusal("csrf_rejected", "the request is not from the web client of this origin");
    }
    return next();
  };
}
