import type { TenantTx } from "@shoutory/db/context";
import { z } from "zod";
import {
  createKey,
  type KeyServer,
  newKeyBody,
  revokeKey,
  rotateBody,
  rotateKey,
  testBody,
  testClient,
  type Writer,
} from "../../ai/keys.js";
import { keyVerdict } from "../../ai/verdict.js";
import { callDefiner } from "../../errors/definer-refusal.js";
import { type App, defineRoute } from "../../http/define-route.js";
import type { AiRouteDeps } from "./deps.js";

// The organization's shared keys and the workspaces each serves, for its Owner or an Admin; the definers say who.

const uuid = z.uuid().transform((id) => id.toLowerCase());
export const organizationParams = z.strictObject({ organization_id: uuid });
const keyParams = z.strictObject({ organization_id: uuid, key_id: uuid });
const grantParams = z.strictObject({ organization_id: uuid, key_id: uuid, workspace_id: uuid });
const BASE = "/api/v1/organizations/{organization_id}/ai/keys";

export interface OrganizationView {
  readonly keys: readonly Record<string, unknown>[];
  readonly servers: readonly (KeyServer & { readonly keys: readonly Record<string, unknown>[] })[];
}

const ownerOf = (organizationId: string) => ({ organizationId, workspaceId: null });
const done = () => new Response(null, { status: 204 });

/** Refuses anyone but the organization's Owner or an Admin. */
export async function organizationView(tx: TenantTx, organizationId: string): Promise<OrganizationView> {
  const { view } = await callDefiner<{ view: OrganizationView }>(tx, "SELECT app.ai_org_view($1) AS view", [
    organizationId,
  ]);
  return view;
}

const writerOf =
  (deps: AiRouteDeps) =>
  (tx: TenantTx, requestId: string, address: string): Writer => ({
    tx,
    keys: deps.keys,
    requestId,
    ip: deps.ipHmac(address),
  });

function registerReadAndCreate(app: App, deps: AiRouteDeps): void {
  const writer = writerOf(deps);
  defineRoute(app, {
    method: "get",
    path: BASE,
    policy: "session",
    access: "user",
    params: organizationParams,
    handler: ({ params, inUserTx }) =>
      inUserTx(async (tx) => ({ keys: (await organizationView(tx, params.organization_id)).keys })),
  });
  defineRoute(app, {
    method: "post",
    path: BASE,
    policy: "step_up",
    access: "user",
    status: 201,
    params: organizationParams,
    body: newKeyBody,
    handler: ({ c, params, body, clientAddress, inUserTx }) =>
      inUserTx((tx) =>
        createKey(writer(tx, c.get("requestId"), clientAddress), ownerOf(params.organization_id), body),
      ),
  });
}

function registerChanges(app: App, deps: AiRouteDeps): void {
  const writer = writerOf(deps);
  defineRoute(app, {
    method: "put",
    path: `${BASE}/{key_id}`,
    policy: "step_up",
    access: "user",
    params: keyParams,
    body: rotateBody,
    handler: async ({ c, params, body, clientAddress, inUserTx }) => {
      await inUserTx((tx) => {
        const by = writer(tx, c.get("requestId"), clientAddress);
        return rotateKey(by, ownerOf(params.organization_id), params.key_id, body.key);
      });
      return done();
    },
  });
  defineRoute(app, {
    method: "delete",
    path: `${BASE}/{key_id}`,
    policy: "step_up",
    access: "user",
    params: keyParams,
    handler: async ({ c, params, clientAddress, inUserTx }) => {
      await inUserTx((tx) => {
        const by = writer(tx, c.get("requestId"), clientAddress);
        return revokeKey(by, ownerOf(params.organization_id), params.key_id);
      });
      return done();
    },
  });
}

function registerGrants(app: App, deps: AiRouteDeps): void {
  for (const [method, definer] of [
    ["put", "app.ai_key_grant"],
    ["delete", "app.ai_key_ungrant"],
  ] as const) {
    defineRoute(app, {
      method,
      path: `${BASE}/{key_id}/workspaces/{workspace_id}`,
      policy: "step_up",
      access: "user",
      params: grantParams,
      handler: async ({ c, params, clientAddress, inUserTx }) => {
        await inUserTx((tx) =>
          callDefiner(tx, `SELECT ${definer}($1, $2, $3, $4, $5)`, [
            params.organization_id,
            params.key_id,
            params.workspace_id,
            c.get("requestId"),
            deps.ipHmac(clientAddress),
          ]),
        );
        return done();
      },
    });
  }
}

function registerTest(app: App, deps: AiRouteDeps): void {
  defineRoute(app, {
    method: "post",
    path: `${BASE}/test`,
    policy: "session",
    access: "user",
    params: organizationParams,
    body: testBody,
    handler: async ({ params, body, inUserTx }) => {
      const client = await inUserTx(async (tx) => {
        const { servers } = await organizationView(tx, params.organization_id);
        return testClient(tx, deps, ownerOf(params.organization_id), body, servers);
      });
      return { verdict: await keyVerdict(client) };
    },
  });
}

export function registerOrganizationAiKeys(app: App, deps: AiRouteDeps): void {
  registerReadAndCreate(app, deps);
  registerChanges(app, deps);
  registerGrants(app, deps);
  registerTest(app, deps);
}
