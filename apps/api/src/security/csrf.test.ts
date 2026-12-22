import type { OriginPolicy, RouteClass } from "@shoutory/core/http/origin-policy";
import { EnvKeyProvider } from "@shoutory/core/keys";
import { createAppPool } from "@shoutory/db/pool";
import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { testAuth } from "../../test/support/auth.js";
import { createApp } from "../app.js";
import { Refusal } from "../errors/refusal.js";
import { createLogger } from "../logging/logger.js";
import { defineRoute } from "../routes/define-route.js";
import { csrf } from "./csrf.js";

const ORIGIN = "https://app.example.test";
const testKeys = new EnvKeyProvider({
  SHOUTORY_ACTIVE_KEY_ID: "k1",
  SHOUTORY_KEK_K1: Buffer.alloc(32, 1).toString("base64"),
});

function build() {
  const logger = createLogger({ secrets: [], stream: { write: () => undefined } });
  const pool = createAppPool("postgres://shoutory_app:app-test-secret-1@127.0.0.1:1/none", () => undefined);
  const auth = testAuth(pool, testKeys, logger, ORIGIN);
  const app = createApp({ publicOrigin: ORIGIN, trustedProxies: [], pool, keys: testKeys, logger, auth });
  let calls = 0;
  for (const method of ["post", "put", "patch", "delete"] as const) {
    defineRoute(app, {
      method,
      path: `/test/${method}`,
      policy: "public",
      access: "none",
      body: z.strictObject({}),
      handler: () => {
        calls += 1;
        return { ok: true };
      },
    });
  }
  const send = (method: string, headers: Record<string, string>, body = "{}") =>
    Promise.resolve(
      app.request(
        `/test/${method.toLowerCase()}`,
        { method, headers: { "content-type": "application/json", ...headers }, body },
        { incoming: { socket: { remoteAddress: "192.0.2.1" } } },
      ),
    );
  return { send, calls: () => calls };
}

const CLIENT = { "x-shoutory-client": "web" };

describe("CSRF on unsafe methods", () => {
  it.each([
    ["same-origin fetch metadata with the client header", { "sec-fetch-site": "same-origin", ...CLIENT }],
    ["no fetch metadata, the exact public origin and the client header", { origin: ORIGIN, ...CLIENT }],
  ])("passes %s", async (_name, headers) => {
    const { send, calls } = build();
    expect((await send("POST", headers)).status).toBe(200);
    expect(calls()).toBe(1);
  });

  it.each([
    ["Sec-Fetch-Site cross-site", { "sec-fetch-site": "cross-site", origin: ORIGIN, ...CLIENT }],
    ["Sec-Fetch-Site same-site", { "sec-fetch-site": "same-site", origin: ORIGIN, ...CLIENT }],
    ["Sec-Fetch-Site none", { "sec-fetch-site": "none", origin: ORIGIN, ...CLIENT }],
    ["Origin null", { origin: "null", ...CLIENT }],
    ["both Sec-Fetch-Site and Origin missing", { ...CLIENT }],
    ["a look-alike origin (suffix)", { origin: `${ORIGIN}.evil.test`, ...CLIENT }],
    ["a look-alike origin (other scheme)", { origin: "http://app.example.test", ...CLIENT }],
    ["a look-alike origin (other port)", { origin: `${ORIGIN}:8443`, ...CLIENT }],
    ["same-origin fetch metadata without the client header", { "sec-fetch-site": "same-origin" }],
    ["the exact origin without the client header", { origin: ORIGIN }],
    ["a wrong client header value", { "sec-fetch-site": "same-origin", "x-shoutory-client": "mobile" }],
    ["an empty bearer scheme", { authorization: "Bearer" }],
    [
      "a bearer credential on a public route, which no key authenticates",
      { authorization: "Bearer test-token-1" },
    ],
  ])("refuses %s with 403 and the envelope before the handler", async (_name, headers) => {
    const { send, calls } = build();
    const response = await send("POST", headers);
    expect(response.status).toBe(403);
    const body = (await response.json()) as { error: { code: string } };
    expect(body.error.code).toBe("csrf_rejected");
    expect(calls()).toBe(0);
  });

  it("a bad CSRF header with an invalid body answers 403, not 400", async () => {
    const { send, calls } = build();
    const response = await send(
      "POST",
      { "sec-fetch-site": "cross-site", ...CLIENT },
      '{"zz-unknown-key":1}',
    );
    expect(response.status).toBe(403);
    expect(calls()).toBe(0);
  });

  it.each(["PUT", "PATCH", "DELETE"])("applies to %s as well", async (method) => {
    const { send, calls } = build();
    expect((await send(method, { "sec-fetch-site": "cross-site", ...CLIENT })).status).toBe(403);
    expect((await send(method, { "sec-fetch-site": "same-origin", ...CLIENT })).status).toBe(200);
    expect(calls()).toBe(1);
  });
});

const PORTAL = "https://portal.example.test";

const policyOf = (allowed: Record<RouteClass, readonly string[]>): OriginPolicy => ({
  isAllowed: async (origin, routeClass) => allowed[routeClass].includes(origin),
  linkBase: () => ORIGIN,
});
const split = policyOf({ app: [ORIGIN], portal: [ORIGIN, PORTAL] });

function guarded(origins: OriginPolicy, routeClass: RouteClass) {
  const app = new Hono();
  let calls = 0;
  app.onError((error, c) => {
    if (!(error instanceof Refusal)) return c.json({ code: "internal_error" }, 500);
    return c.json({ code: error.code }, error.code === "csrf_rejected" ? 403 : 503);
  });
  app.post("/x", csrf(origins, routeClass), (c) => {
    calls += 1;
    return c.json({ ok: true });
  });
  const send = (headers: Record<string, string>) => app.request("/x", { method: "POST", headers });
  return { send, calls: () => calls };
}

describe("CSRF through the origin policy", () => {
  it.each([
    ["app", "a foreign origin", "https://evil.example.test"],
    ["portal", "a foreign origin", "https://evil.example.test"],
  ] as const)(
    "on the %s class, %s is refused even with Sec-Fetch-Site same-origin, and the handler never runs",
    async (routeClass, _kind, origin) => {
      const { send, calls } = guarded(split, routeClass);
      const response = await send({ origin, "sec-fetch-site": "same-origin", ...CLIENT });
      expect(response.status).toBe(403);
      expect(calls()).toBe(0);
    },
  );

  it("a portal origin passes on a portal route and is refused on an app route", async () => {
    const onPortal = guarded(split, "portal");
    const onApp = guarded(split, "app");
    const headers = { origin: PORTAL, "sec-fetch-site": "same-origin", ...CLIENT };
    expect((await onPortal.send(headers)).status).toBe(200);
    expect((await onApp.send(headers)).status).toBe(403);
    expect(onApp.calls()).toBe(0);
  });

  it.each([
    ["Sec-Fetch-Site same-origin alone", { "sec-fetch-site": "same-origin", ...CLIENT }, 200],
    ["neither header", { ...CLIENT }, 403],
    ["Sec-Fetch-Site cross-site alone", { "sec-fetch-site": "cross-site", ...CLIENT }, 403],
  ] as const)("with no Origin, %s answers %i", async (_name, headers, status) => {
    const { send } = guarded(split, "portal");
    expect((await send(headers)).status).toBe(status);
  });

  it("a policy that fails answers 503 and the handler never runs", async () => {
    const failing = { isAllowed: () => Promise.reject(new Error("lookup failed")), linkBase: () => ORIGIN };
    const { send, calls } = guarded(failing, "app");
    expect((await send({ origin: ORIGIN, ...CLIENT })).status).toBe(503);
    expect(calls()).toBe(0);
  });

  it("a request without the client header is refused before the policy is asked", async () => {
    let asked = 0;
    const counting = {
      isAllowed: async () => {
        asked += 1;
        return true;
      },
      linkBase: () => ORIGIN,
    };
    const { send } = guarded(counting, "app");
    expect((await send({ origin: ORIGIN, "sec-fetch-site": "same-origin" })).status).toBe(403);
    expect(asked).toBe(0);
  });
});
