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
import { shownServerUrl } from "../../ai/server-url.js";
import { keyVerdict } from "../../ai/verdict.js";
import { callDefiner } from "../../errors/definer-refusal.js";
import { type App, defineRoute } from "../../http/define-route.js";
import type { AiRouteDeps } from "./deps.js";

// A workspace's own keys, for whoever holds settings.manage. Of the organization's keys a workspace learns only which
// providers one serves it with.

const uuid = z.uuid().transform((id) => id.toLowerCase());
const params = z.strictObject({ workspace_id: uuid });
const keyParams = z.strictObject({ workspace_id: uuid, key_id: uuid });
const BASE = "/api/v1/workspaces/{workspace_id}/ai/keys";
const MANAGE = { workspace: "workspace_id", permission: "settings.manage" } as const;
const MANAGE_SPLIT = { ...MANAGE, split: true } as const;

const OWN = `SELECT id, provider_kind AS provider, host_entry_id AS server_id, label, last4, created_at, updated_at
  FROM app.ai_credentials WHERE workspace_id = $1 AND revoked_at IS NULL ORDER BY created_at, id`;

interface View {
  /** The name of who added each own key, by key id; null when that person is gone. */
  readonly added_by: Readonly<Record<string, string | null>>;
  readonly organization_providers: readonly string[];
  readonly servers: readonly KeyServer[];
}

const ownerOf = (workspaceId: string) => ({ organizationId: null, workspaceId });

async function viewOf(tx: TenantTx, workspaceId: string): Promise<View> {
  const { view } = await callDefiner<{ view: View }>(tx, "SELECT app.ai_workspace_view($1) AS view", [
    workspaceId,
  ]);
  return view;
}

function registerRead(app: App): void {
  defineRoute(app, {
    method: "get",
    path: BASE,
    policy: "session",
    access: MANAGE,
    params,
    handler: async ({ tx, scope }) => {
      const own = await tx.query<{ id: string }>(OWN, [scope.workspaceId]);
      const view = await viewOf(tx, scope.workspaceId);
      return {
        keys: own.rows.map((key) => ({ ...key, added_by: view.added_by[key.id] ?? null })),
        organization_providers: view.organization_providers,
        servers: view.servers.map((server) => ({ id: server.id, base_url: shownServerUrl(server) })),
      };
    },
  });
}

function registerWrites(app: App, deps: AiRouteDeps): void {
  const writer = (tx: TenantTx, requestId: string, address: string): Writer => ({
    tx,
    keys: deps.keys,
    requestId,
    ip: deps.ipHmac(address),
  });
  defineRoute(app, {
    method: "post",
    path: BASE,
    policy: "step_up",
    access: MANAGE,
    status: 201,
    params,
    body: newKeyBody,
    handler: ({ c, tx, scope, body, clientAddress }) =>
      createKey(writer(tx, c.get("requestId"), clientAddress), ownerOf(scope.workspaceId), body),
  });
  defineRoute(app, {
    method: "put",
    path: `${BASE}/{key_id}`,
    policy: "step_up",
    access: MANAGE,
    params: keyParams,
    body: rotateBody,
    handler: async ({ c, tx, scope, params: found, body, clientAddress }) => {
      const by = writer(tx, c.get("requestId"), clientAddress);
      await rotateKey(by, ownerOf(scope.workspaceId), found.key_id, body.key);
      return new Response(null, { status: 204 });
    },
  });
  defineRoute(app, {
    method: "delete",
    path: `${BASE}/{key_id}`,
    policy: "step_up",
    access: MANAGE,
    params: keyParams,
    handler: async ({ c, tx, scope, params: found, clientAddress }) => {
      const by = writer(tx, c.get("requestId"), clientAddress);
      await revokeKey(by, ownerOf(scope.workspaceId), found.key_id);
      return new Response(null, { status: 204 });
    },
  });
}

function registerTest(app: App, deps: AiRouteDeps): void {
  defineRoute(app, {
    method: "post",
    path: `${BASE}/test`,
    policy: "session",
    access: MANAGE_SPLIT,
    params,
    body: testBody,
    handler: async ({ scoped, body }) => {
      const client = await scoped(true, async (tx, scope) => {
        const { servers } = await viewOf(tx, scope.workspaceId);
        return testClient(tx, deps, ownerOf(scope.workspaceId), body, servers);
      });
      return { verdict: await keyVerdict(client) };
    },
  });
}

export function registerWorkspaceAiKeys(app: App, deps: AiRouteDeps): void {
  registerRead(app);
  registerWrites(app, deps);
  registerTest(app, deps);
}
