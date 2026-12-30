import { randomUUID } from "node:crypto";
import { z } from "zod";
import { serverAddress, shownServerUrl } from "../../ai/server-url.js";
import { callDefiner, callDefinerRows } from "../../errors/definer-refusal.js";
import { Refusal } from "../../errors/refusal.js";
import { type App, defineRoute } from "../../http/define-route.js";
import type { AiRouteDeps } from "./deps.js";
import { organizationParams, organizationView } from "./organization-keys.js";

// The organization's own model servers. An entry is never edited, so a stored key never follows a changed address.

const uuid = z.uuid().transform((id) => id.toLowerCase());
const serverParams = z.strictObject({ organization_id: uuid, server_id: uuid });
const newServer = z.strictObject({ base_url: z.string().min(1).max(500) });
const BASE = "/api/v1/organizations/{organization_id}/ai/servers";

function registerRead(app: App, deps: AiRouteDeps): void {
  defineRoute(app, {
    method: "get",
    path: BASE,
    policy: "session",
    access: "user",
    params: organizationParams,
    handler: async ({ params, inUserTx }) => {
      const view = await inUserTx((tx) => organizationView(tx, params.organization_id));
      return {
        can_add: await deps.hosts.mayAdd(params.organization_id),
        servers: view.servers.map((server) => ({
          id: server.id,
          base_url: shownServerUrl(server),
          // What removing this server would stop.
          keys: server.keys,
        })),
      };
    },
  });
}

function registerAdd(app: App, deps: AiRouteDeps): void {
  defineRoute(app, {
    method: "post",
    path: BASE,
    policy: "step_up",
    access: "user",
    status: 201,
    params: organizationParams,
    body: newServer,
    handler: async ({ c, params, body, clientAddress, inUserTx }) => {
      // The caller first, so that neither the address nor the operator's list answers a stranger.
      await inUserTx((tx) => organizationView(tx, params.organization_id));
      const at = serverAddress(deps.ai, body.base_url);
      if (!(await deps.hosts.mayAdd(params.organization_id))) {
        throw new Refusal("forbidden", "servers cannot be added here");
      }
      const id = randomUUID();
      await inUserTx(async (tx) => {
        await callDefiner(tx, "SELECT app.ai_host_add($1, $2, $3, $4, $5, $6, $7, $8)", [
          params.organization_id,
          id,
          at.scheme,
          at.host,
          at.port,
          at.basePath,
          c.get("requestId"),
          deps.ipHmac(clientAddress),
        ]);
      });
      return { id };
    },
  });
}

function registerRemove(app: App, deps: AiRouteDeps): void {
  defineRoute(app, {
    method: "delete",
    path: `${BASE}/{server_id}`,
    policy: "step_up",
    access: "user",
    params: serverParams,
    handler: async ({ c, params, clientAddress, inUserTx }) => {
      const revoked = await inUserTx((tx) =>
        callDefinerRows<{ id: string }>(tx, "SELECT app.ai_host_remove($1, $2, $3, $4) AS id", [
          params.organization_id,
          params.server_id,
          c.get("requestId"),
          deps.ipHmac(clientAddress),
        ]),
      );
      return { revoked_key_ids: revoked.map((row) => row.id) };
    },
  });
}

export function registerOrganizationAiServers(app: App, deps: AiRouteDeps): void {
  registerRead(app, deps);
  registerAdd(app, deps);
  registerRemove(app, deps);
}
