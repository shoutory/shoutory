import { z } from "zod";
import { Refusal } from "../../src/errors/refusal.js";
import type { RouteRegister } from "../../src/routes/define-route.js";

// Fixture routes for the public API tests. They are registered only in a test app, over the framework, and never
// shipped; they are flagged publicApi, so they get the envelope, the limits, the log and the output allowlist.
export const WS_TEMPLATE = "/api/v1/workspaces/{workspace_id}/fixture";
export const KNOWN_ITEM = "019a0000-0000-7000-8000-0000000000e1";
export const MISSING_ITEM = "019a0000-0000-7000-8000-0000000000e2";
export const PLANTED = "planted-column-value-1";
export const CANARY = "canary-value-for-public-api-1";
export const handled = { count: 0 };

const ITEM = z.object({ id: z.string(), title: z.string() });
const params = z.strictObject({ workspace_id: z.uuid() });
const itemParams = z.strictObject({ workspace_id: z.uuid(), item_id: z.uuid() });
const VIEW = { workspace: "workspace_id", permission: "posts.view" } as const;

function readRoutes({ defineRoute }: RouteRegister): void {
  defineRoute({
    method: "get",
    path: `${WS_TEMPLATE}/items/{item_id}`,
    policy: "session",
    access: VIEW,
    params: itemParams,
    publicApi: true,
    output: ITEM,
    handler: ({ params: p }) => {
      handled.count += 1;
      if (p.item_id !== KNOWN_ITEM) throw new Refusal("not_found", "no such item");
      return { id: p.item_id, title: "the item" };
    },
  });
  defineRoute({
    method: "get",
    path: `${WS_TEMPLATE}/rows`,
    policy: "session",
    access: VIEW,
    params,
    publicApi: true,
    output: z.object({
      items: z.array(z.object({ id: z.string(), title: z.string(), nested: z.object({ a: z.string() }) })),
    }),
    handler: () => ({
      password_hash: PLANTED,
      items: [1, 2].map((n) => ({
        id: `row-${n}`,
        title: "row",
        token_column: PLANTED,
        nested: { a: "kept", b_column: PLANTED },
      })),
    }),
  });
  defineRoute({
    method: "get",
    path: `${WS_TEMPLATE}/broken`,
    policy: "session",
    access: VIEW,
    params,
    publicApi: true,
    output: ITEM,
    handler: () => ({ id: 7, title: CANARY, password_hash: CANARY }),
  });
}

function guardRoutes({ defineRoute }: RouteRegister): void {
  defineRoute({
    method: "get",
    path: `${WS_TEMPLATE}/edit`,
    policy: "session",
    access: { workspace: "workspace_id", permission: "posts.edit" },
    params,
    publicApi: true,
    output: ITEM,
    handler: () => ({ id: "x", title: "y" }),
  });
  defineRoute({
    method: "get",
    path: "/api/v1/fixture/open",
    policy: "public",
    access: "none",
    publicApi: true,
    output: z.object({ ok: z.boolean() }),
    handler: () => {
      handled.count += 1;
      return { ok: true };
    },
  });
  defineRoute({
    method: "get",
    path: "/fixture/plain",
    policy: "public",
    access: "none",
    query: z.strictObject({ token: z.string().max(64) }),
    handler: () => ({ plain: true }),
  });
}

export function registerFixtureRoutes(register: RouteRegister): void {
  readRoutes(register);
  guardRoutes(register);
}
