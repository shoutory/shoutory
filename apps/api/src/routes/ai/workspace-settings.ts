import { AI_PROVIDER_KINDS, type AiProviderKind } from "@shoutory/core/ai";
import type { TenantTx } from "@shoutory/db/context";
import { z } from "zod";
import { type KeyServer, SERVER_RULE, serverFits } from "../../ai/keys.js";
import { modelId, modelList, modelListClient } from "../../ai/model-list.js";
import { shownServerUrl } from "../../ai/server-url.js";
import { callDefiner } from "../../errors/definer-refusal.js";
import { type App, defineRoute } from "../../http/define-route.js";
import type { AiRouteDeps } from "./deps.js";

// What a workspace's AI may spend and with whose model, for whoever holds settings.manage. The definers check every
// right again, and that only the Owner turns AI on.

const uuid = z.uuid().transform((id) => id.toLowerCase());
const params = z.strictObject({ workspace_id: uuid });
const BASE = "/api/v1/workspaces/{workspace_id}/ai";
const MANAGE = { workspace: "workspace_id", permission: "settings.manage" } as const;
const MANAGE_SPLIT = { ...MANAGE, split: true } as const;

const chosen = { provider: z.enum(AI_PROVIDER_KINDS), server_id: uuid.optional() };
const providerBody = z.strictObject({ ...chosen, model: modelId }).refine(serverFits, SERVER_RULE);
const modelsBody = z.strictObject(chosen).refine(serverFits, SERVER_RULE);
const limitBody = z.strictObject({ daily_credit_cap: z.int().min(1_000_000).max(10_000_000_000) });

interface SettingsView {
  readonly ai_enabled: boolean;
  readonly daily_credit_cap: number;
  readonly used_credits: number;
  /** The same credits by the feature that spent them; a feature that spent none is absent. */
  readonly by_feature: Readonly<Record<string, number>>;
  readonly day: string;
  readonly zone: string;
  readonly provider_kind: AiProviderKind | null;
  readonly host_entry_id: string | null;
  readonly model: string | null;
  readonly server: Address | null;
  readonly providers: readonly {
    readonly provider_kind: AiProviderKind;
    readonly host_entry_id: string | null;
    readonly source: "workspace" | "org";
    readonly server: Address | null;
  }[];
}

type Address = Omit<KeyServer, "id">;
const urlOf = (server: Address | null) => (server ? shownServerUrl(server) : null);

async function usageOf(tx: TenantTx, workspaceId: string) {
  const { view } = await callDefiner<{ view: SettingsView }>(tx, "SELECT app.ai_settings_view($1) AS view", [
    workspaceId,
  ]);
  const { provider_kind: provider, host_entry_id: server_id, providers, server, ...rest } = view;
  return {
    ...rest,
    provider,
    server_id,
    base_url: urlOf(server),
    providers: providers.map((one) => ({
      provider: one.provider_kind,
      server_id: one.host_entry_id,
      source: one.source,
      base_url: urlOf(one.server),
    })),
  };
}

function registerRead(app: App): void {
  defineRoute(app, {
    method: "get",
    path: `${BASE}/usage`,
    policy: "session",
    access: MANAGE,
    params,
    handler: ({ tx, scope }) => usageOf(tx, scope.workspaceId),
  });
}

const DONE = () => new Response(null, { status: 204 });

function registerSaves(app: App, deps: AiRouteDeps): void {
  // What a save does not name stays as it is.
  const save = (tx: TenantTx, values: unknown[], requestId: string, address: string) =>
    callDefiner(tx, "SELECT app.ai_settings_save($1, $2, $3, $4, $5, $6, $7)", [
      ...values,
      requestId,
      deps.ipHmac(address),
    ]);
  defineRoute(app, {
    method: "put",
    path: `${BASE}/provider`,
    policy: "session",
    access: MANAGE,
    params,
    body: providerBody,
    handler: async ({ c, tx, scope, body, clientAddress }) => {
      const values = [scope.workspaceId, body.provider, body.server_id ?? null, body.model, null];
      await save(tx, values, c.get("requestId"), clientAddress);
      return DONE();
    },
  });
  defineRoute(app, {
    method: "put",
    path: `${BASE}/limit`,
    policy: "session",
    access: MANAGE,
    params,
    body: limitBody,
    handler: async ({ c, tx, scope, body, clientAddress }) => {
      const values = [scope.workspaceId, null, null, null, body.daily_credit_cap];
      await save(tx, values, c.get("requestId"), clientAddress);
      return DONE();
    },
  });
}

function registerSwitch(app: App, deps: AiRouteDeps, to: "on" | "off"): void {
  defineRoute(app, {
    method: "post",
    path: `${BASE}/${to}`,
    // Turning AI off must stay one step; turning it on spends money again.
    policy: to === "on" ? "step_up" : "session",
    access: MANAGE,
    params,
    handler: async ({ c, tx, scope, clientAddress }) => {
      await callDefiner(tx, "SELECT app.ai_settings_switch($1, $2, $3, $4)", [
        scope.workspaceId,
        to === "on",
        c.get("requestId"),
        deps.ipHmac(clientAddress),
      ]);
      return DONE();
    },
  });
}

// A POST, so that another site cannot spend the workspace's allowance of lists with a link.
function registerModels(app: App, deps: AiRouteDeps): void {
  defineRoute(app, {
    method: "post",
    path: `${BASE}/models`,
    policy: "session",
    access: MANAGE_SPLIT,
    params,
    body: modelsBody,
    handler: async ({ scoped, body }) => {
      const client = await scoped(true, (tx, scope) =>
        modelListClient(tx, deps, {
          workspaceId: scope.workspaceId,
          kind: body.provider,
          hostEntryId: body.server_id ?? null,
        }),
      );
      return { provider: body.provider, ...(await modelList(client)) };
    },
  });
}

export function registerWorkspaceAiSettings(app: App, deps: AiRouteDeps): void {
  registerRead(app);
  registerSaves(app, deps);
  registerSwitch(app, deps, "off");
  registerSwitch(app, deps, "on");
  registerModels(app, deps);
}
