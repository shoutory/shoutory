import { OpenAPIHono } from "@hono/zod-openapi";
import { settingsSchema } from "@shoutory/core/content";
import { defaultOriginPolicy } from "@shoutory/core/http/origin-policy";
import type { AppPool } from "@shoutory/db/pool";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { createLogger } from "../logging/logger.js";
import type { RateLimiter } from "../public/v1/rate-limit.js";
import { type App, type AppEnv, defineRoute, initRoutes } from "./define-route.js";

const stream = { write: () => undefined };
function newApp(): App {
  const app = new OpenAPIHono<AppEnv>();
  initRoutes(
    app,
    "https://app.example.test",
    {
      resolveSession: () => Promise.resolve(null),
      keyDigest: () => Buffer.alloc(32),
      requireStepUp: () => Promise.resolve(),
      spendPortalRead: () => Promise.resolve(),
      limiter: {} as RateLimiter,
      mailConfigured: false,
    },
    {} as AppPool,
    createLogger({ secrets: [], stream }),
    defaultOriginPolicy("https://app.example.test"),
  );
  return app;
}

const ITEM = z.object({ id: z.string(), title: z.string() });
const WS = z.strictObject({ workspace_id: z.uuid() });
let counter = 0;
const path = (workspace = true): string =>
  `${workspace ? "/api/v1/workspaces/{workspace_id}" : "/api/v1"}/registration-${++counter}`;

// The only two routes that take a raw body for a key: the original of an upload and a part of a filesystem upload.
const RAW_BODY_PATHS = [
  "/api/v1/workspaces/{workspace_id}/media/{media_id}/original",
  "/api/v1/workspaces/{workspace_id}/media/{media_id}/parts/{number}",
];

// One row per pair of the publicApi flag and the policy (and the options that cannot meet it); an illegal pair throws
// when the route is registered, so a mistake never reaches a running server.
const PAIRS: [string, (p: string) => Parameters<typeof defineRoute>[1], boolean][] = [
  [
    "publicApi with the session policy and a workspace access",
    (p) => ({
      method: "get",
      path: p,
      policy: "session",
      access: { workspace: "workspace_id" },
      params: WS,
      publicApi: true,
      output: ITEM,
      handler: () => ({ id: "x", title: "y" }),
    }),
    true,
  ],
  [
    "publicApi with the public policy and access none",
    (p) => ({
      method: "get",
      path: p,
      policy: "public",
      access: "none",
      publicApi: true,
      output: ITEM,
      handler: () => ({ id: "x", title: "y" }),
    }),
    true,
  ],
  [
    "publicApi with the bearer policy and a workspace access",
    (p) => ({
      method: "get",
      path: p,
      policy: "bearer",
      access: { workspace: "workspace_id", permission: "posts.view" },
      scope: "posts:read",
      params: WS,
      publicApi: true,
      output: ITEM,
      handler: () => ({ id: "x", title: "y" }),
    }),
    true,
  ],
  [
    "publicApi with the either policy, a scope and a workspace access",
    (p) => ({
      method: "get",
      path: p,
      policy: "either",
      access: { workspace: "workspace_id", permission: "posts.view" },
      scope: "posts:read",
      params: WS,
      publicApi: true,
      output: ITEM,
      handler: () => ({ id: "x", title: "y" }),
    }),
    true,
  ],
  [
    "publicApi with the either policy and no scope, which no key could be checked against",
    (p) => ({
      method: "get",
      path: p,
      policy: "either",
      access: { workspace: "workspace_id", permission: "posts.view" },
      params: WS,
      publicApi: true,
      output: ITEM,
      handler: () => ({ id: "x", title: "y" }),
    }),
    false,
  ],
  [
    "publicApi with the bearer policy and no scope, which no key could be checked against (publicApi)",
    (p) => ({
      method: "get",
      path: p,
      policy: "bearer",
      access: { workspace: "workspace_id", permission: "posts.view" },
      params: WS,
      publicApi: true,
      output: ITEM,
      handler: () => ({ id: "x", title: "y" }),
    }),
    false,
  ],
  [
    "publicApi with the session policy and a scope, which a session never checks (publicApi)",
    (p) => ({
      method: "get",
      path: p,
      policy: "session",
      access: { workspace: "workspace_id", permission: "posts.view" },
      scope: "posts:read",
      params: WS,
      publicApi: true,
      output: ITEM,
      handler: () => ({ id: "x", title: "y" }),
    }),
    false,
  ],
  [
    "the bearer policy without publicApi, which would skip the buckets",
    (p) => ({
      method: "get",
      path: p,
      policy: "bearer",
      access: { workspace: "workspace_id" },
      params: WS,
      handler: () => ({ id: "x", title: "y" }),
    }),
    false,
  ],
  [
    "publicApi with the bearer policy on a cookieOnly route",
    (p) => ({
      method: "get",
      path: p,
      policy: "bearer",
      access: { workspace: "workspace_id" },
      scope: "posts:read",
      params: WS,
      cookieOnly: true,
      publicApi: true,
      output: ITEM,
      handler: () => ({ id: "x", title: "y" }),
    }),
    false,
  ],
  [
    "publicApi with the bearer policy on a raw body route",
    (p) => ({
      method: "put",
      path: p,
      policy: "bearer",
      access: { workspace: "workspace_id", permission: "posts.edit" },
      scope: "posts:create",
      params: WS,
      rawBody: { maxBytes: 1024 },
      publicApi: true,
      output: ITEM,
      handler: () => ({ id: "x", title: "y" }),
    }),
    false,
  ],
  [
    "publicApi with the step_up policy",
    (p) => ({
      method: "get",
      path: p,
      policy: "step_up",
      access: "user",
      publicApi: true,
      output: ITEM,
      handler: () => ({ id: "x", title: "y" }),
    }),
    false,
  ],
  [
    "publicApi with the portal policy",
    (p) => ({
      method: "get",
      path: p,
      policy: "portal",
      access: "none",
      publicApi: true,
      output: ITEM,
      handler: () => ({ id: "x", title: "y" }),
    }),
    false,
  ],
  [
    "publicApi on a cookieOnly route",
    (p) => ({
      method: "get",
      path: p,
      policy: "session",
      access: "user",
      cookieOnly: true,
      publicApi: true,
      output: ITEM,
      handler: () => ({ id: "x", title: "y" }),
    }),
    false,
  ],
  [
    "publicApi with the token CSRF opt-out",
    (p) => ({
      method: "post",
      path: `${p}/{token}`,
      policy: "public",
      access: "none",
      csrf: "token",
      params: z.strictObject({ token: z.string().max(64) }),
      body: z.strictObject({}),
      publicApi: true,
      output: ITEM,
      handler: () => ({ id: "x", title: "y" }),
    }),
    false,
  ],
  ...RAW_BODY_PATHS.map((named): [string, (p: string) => Parameters<typeof defineRoute>[1], boolean] => [
    `publicApi on the named raw body route ${named}`,
    () => ({
      method: "put",
      path: named,
      policy: "either",
      access: { workspace: "workspace_id", permission: "library.edit", split: true },
      scope: "drafts:create",
      params: z.strictObject({ workspace_id: z.uuid(), media_id: z.uuid(), number: z.string().optional() }),
      rawBody: { maxBytes: 1024 },
      publicApi: true,
      output: ITEM,
      handler: () => ({ id: "x", title: "y" }),
    }),
    true,
  ]),
  [
    "publicApi on a raw body route",
    (p) => ({
      method: "put",
      path: p,
      policy: "session",
      access: { workspace: "workspace_id", permission: "posts.edit" },
      params: WS,
      rawBody: { maxBytes: 1024 },
      publicApi: true,
      output: ITEM,
      handler: () => ({ id: "x", title: "y" }),
    }),
    false,
  ],
];

describe("defineRoute refuses an illegal publicApi pair when the route is registered", () => {
  it.each(PAIRS)("%s", (_name, build, legal) => {
    const app = newApp();
    const register = () => defineRoute(app, build(path(true)));
    if (legal) expect(register).not.toThrow();
    else expect(register).toThrow(/publicApi/);
  });
});

const flagged = (output: unknown) => (p: string) =>
  ({
    method: "get",
    path: p,
    policy: "session",
    access: { workspace: "workspace_id" },
    params: WS,
    publicApi: true,
    output,
    handler: () => ({}),
  }) as unknown as Parameters<typeof defineRoute>[1];

// The output is an allowlist: only a plain z.object strips what the handler left in. Strip is Zod's default for
// z.object; strict turns an extra database column into an error instead of dropping it, and the loose, catchall, any,
// unknown and open-record forms let a column through.
const OUTPUTS: [string, unknown, boolean][] = [
  [
    "a plain object with a nested object and an array of objects",
    z.object({
      a: z.object({ b: z.string() }),
      c: z.array(ITEM),
      d: z.string().nullable(),
      e: z.enum(["x", "y"]),
    }),
    true,
  ],
  ["a loose object", z.looseObject({ a: z.string() }), false],
  ["a strict object", z.strictObject({ a: z.string() }), false],
  ["an object with a catchall", z.object({ a: z.string() }).catchall(z.string()), false],
  ["a nested loose object", z.object({ a: z.looseObject({ b: z.string() }) }), false],
  ["a loose object inside an array", z.object({ a: z.array(z.looseObject({ b: z.string() })) }), false],
  ["an any leaf", z.object({ a: z.any() }), false],
  ["an unknown leaf", z.object({ a: z.unknown() }), false],
  ["an open record leaf", z.object({ a: z.record(z.string(), z.string()) }), false],
  ["the named bounded settings object", z.object({ a: settingsSchema, b: settingsSchema.optional() }), true],
  [
    "a record of JSON-like values the schema does not bound",
    z.object({ a: z.record(z.string(), z.json()) }),
    false,
  ],
  ["a tuple of plain objects", z.object({ a: z.tuple([ITEM, ITEM]) }), true],
  ["a tuple with an open rest", z.object({ a: z.tuple([z.string()], z.unknown()) }), false],
  ["a tuple whose rest is a loose object", z.object({ a: z.tuple([z.string()], z.looseObject({})) }), false],
  ["no output schema", undefined, false],
];

describe("defineRoute accepts only a plain object as the output of a publicApi route", () => {
  it.each(OUTPUTS)("%s", (_name, output, accepted) => {
    const app = newApp();
    const register = () => defineRoute(app, flagged(output)(path(true)));
    if (accepted) expect(register).not.toThrow();
    else expect(register).toThrow(/output/);
  });
});

const effect = (method: "post" | "delete" | "get", extra: object) => (p: string) =>
  ({
    method,
    path: p,
    policy: "session",
    access: { workspace: "workspace_id", permission: "posts.edit" },
    params: WS,
    ...(method === "get" ? {} : { body: z.strictObject({}) }),
    publicApi: true,
    output: ITEM,
    handler: () => ({ id: "x", title: "y" }),
    ...extra,
  }) as unknown as Parameters<typeof defineRoute>[1];

const EFFECTS: [string, ReturnType<typeof effect>, RegExp | undefined][] = [
  ["a POST with no declaration", effect("post", {}), /idempotent/],
  ["a DELETE with no declaration", effect("delete", {}), /idempotent/],
  ["a POST that stores its answer", effect("post", { idempotent: "store" }), undefined],
  ["a DELETE that stores its answer", effect("delete", { idempotent: "store" }), undefined],
  ["a POST that answers once", effect("post", { idempotent: "no_answer" }), undefined],
  ["a POST that changes nothing", effect("post", { effect: false }), undefined],
  ["a GET with no declaration", effect("get", {}), undefined],
  ["an idempotent GET", effect("get", { idempotent: "store" }), /idempotent route/],
  [
    "an idempotent route of a public caller",
    effect("post", { idempotent: "store", policy: "public", access: "none" }),
    /idempotent route/,
  ],
];

describe("defineRoute makes a public route with an effect declare how it is repeated", () => {
  it.each(EFFECTS)("%s", (_name, build, refused) => {
    const register = () => defineRoute(newApp(), build(path(true)));
    if (refused) expect(register).toThrow(refused);
    else expect(register).not.toThrow();
  });
});
