import { SUBSCRIBABLE_EVENTS } from "@shoutory/core/events/catalog";
import { z } from "zod";
import type { RouteAnswer, RouteCall } from "../http/define-route.js";
import type { Call } from "./call.js";
import { asRecord, dataOf, failureOf, pageOf, ToolFailure } from "./result.js";
import { idempotencyKey, pageCursor, type ToolDef, tool, workspaceId } from "./tool.js";

// The webhook tools run the routes of the webhook endpoints as the key, so they refuse whatever those refuse, a
// connected app included. A tool answer never holds a signing secret or anything a receiver wrote.
const SCOPE = "webhooks:manage";
const KEY_ONLY = " Works with an API key only, not with a connected app.";
const FIND_WEBHOOK = "Find the webhook with list_webhooks.";
const NEW_SECRET =
  "The signing secret is not shown here. A signed-in person rotates the secret on the Webhooks page to get one.";

const webhookId = z.uuid().describe("The webhook's id, from list_webhooks.");
const version = z.number().int().min(1).describe("The webhook's version, from list_webhooks.");
const eventTypes = z
  .array(z.enum(SUBSCRIBABLE_EVENTS as [string, ...string[]]))
  .min(1)
  .max(SUBSCRIBABLE_EVENTS.length);

const webhook = z.object({
  webhook_id: z.string(),
  url: z.string(),
  event_types: z.array(z.string()),
  status: z.string(),
  consecutive_failures: z.number(),
  version: z.number(),
  last_response: z.object({ class: z.string(), status: z.number().nullable(), at: z.string() }).nullable(),
});

const shown = (row: Record<string, unknown>) => ({
  webhook_id: row.id,
  url: row.url,
  event_types: row.event_types,
  status: row.status,
  consecutive_failures: row.consecutive_failures,
  version: row.version,
  last_response: row.last_response ?? null,
});

const pathOf = (workspace: string, id?: string): string =>
  `/api/v1/workspaces/${workspace}/webhook-endpoints${id === undefined ? "" : `/${id.toLowerCase()}`}`;

// A stale version is answered with where the current one is read; the shared text speaks of posts.
function answered(answer: RouteAnswer): RouteAnswer {
  const failed = failureOf(answer);
  if (failed?.code !== "stale_version") return answer;
  throw new ToolFailure(failed.code, failed.message, "Call list_webhooks and use the current version.");
}

async function reached(call: Call, workspaceIdGiven: string) {
  const workspace = workspaceIdGiven.toLowerCase();
  const key = await call.keyFor(workspace);
  call.need(key, SCOPE);
  return { workspace, send: async (request: RouteCall) => answered(await call.rest(key, request)) };
}

const listWebhooks = tool({
  name: "list_webhooks",
  title: "List webhooks",
  description:
    "Lists the webhooks of a workspace, 10 a page: address without its query, subscribed events, status, version and the newest answer; next_cursor gives the next page. Not for reading what was sent or for sending an event again; a person does that on the Webhooks page." +
    KEY_ONLY,
  scope: SCOPE,
  kind: "read",
  input: z.strictObject({ workspace_id: workspaceId, cursor: pageCursor }),
  output: z.object({ webhooks: z.array(webhook), next_cursor: z.string().optional() }),
  run: async (args, call) => {
    const { workspace, send } = await reached(call, args.workspace_id);
    const query = { limit: "10", ...(args.cursor === undefined ? {} : { cursor: args.cursor }) };
    const found = pageOf(await send({ method: "GET", path: pathOf(workspace), query }));
    return {
      webhooks: found.rows.map(shown),
      ...(found.next === null ? {} : { next_cursor: found.next }),
    };
  },
});

const saveInput = z.strictObject({
  workspace_id: workspaceId,
  idempotency_key: idempotencyKey,
  webhook_id: webhookId.optional().describe("Leave out to create a webhook."),
  version: version.optional().describe("Required to change a webhook."),
  url: z.string().min(1).max(2048).optional().describe("The https address. Required to create."),
  event_types: eventTypes
    .optional()
    .describe("The events to send, such as operation.published. Required to create."),
  enabled: z.boolean().optional().describe("Switches a webhook off or back on."),
});
type Save = z.infer<typeof saveInput>;
type Send = Awaited<ReturnType<typeof reached>>["send"];

const needed = (field: string): ToolFailure =>
  new ToolFailure("validation_failed", `${field} is missing or not valid.`, "Send it and call again.");

async function createWebhook(args: Save, workspace: string, send: Send) {
  if (args.url === undefined) throw needed("url");
  if (args.event_types === undefined) throw needed("event_types");
  if (args.enabled === false) throw needed("enabled");
  const made = dataOf(
    await send({
      method: "POST",
      path: pathOf(workspace),
      body: { url: args.url, event_types: args.event_types },
      idempotencyKey: args.idempotency_key,
    }),
  );
  return { webhook_id: made.id, version: made.version, notes: made.notes ?? [], next_step: NEW_SECRET };
}

async function changeWebhook(args: Save, id: string, workspace: string, send: Send) {
  if (args.version === undefined) throw needed("version");
  const path = pathOf(workspace, id);
  if (args.url !== undefined && args.url !== dataOf(await send({ method: "GET", path })).url) {
    throw new ToolFailure(
      "validation_failed",
      "The address of a webhook cannot be changed here: it gets a new secret that this answer would not show.",
      "Ask a signed-in person to change it on the Webhooks page, or create a new webhook.",
    );
  }
  const body = {
    ...(args.event_types === undefined ? {} : { event_types: args.event_types }),
    ...(args.enabled === undefined ? {} : { enabled: args.enabled }),
  };
  const saved = dataOf(
    await send({
      method: "PATCH",
      path,
      body,
      idempotencyKey: args.idempotency_key,
      ifMatch: `"${args.version}"`,
    }),
  );
  return { webhook_id: saved.id, version: saved.version, notes: [], next_step: "The webhook is saved." };
}

const saveWebhook = tool({
  name: "save_webhook",
  openWorld: true,
  findWith: FIND_WEBHOOK,
  // The route keeps the key of a new webhook without its answer, which holds the secret: a repeat cannot read it.
  shownBy: "list_webhooks",
  title: "Create or change a webhook",
  description:
    "Creates a webhook (url and event_types), or changes the events or switches off or on the one named by webhook_id and version. Ask the person before sending anything to an address. Not for changing an address or getting a signing secret; a signed-in person does that on the Webhooks page." +
    KEY_ONLY,
  scope: SCOPE,
  kind: "write",
  input: saveInput,
  output: z.object({
    webhook_id: z.string(),
    version: z.number(),
    notes: z.array(z.string()),
    next_step: z.string(),
  }),
  run: async (args, call) => {
    const { workspace, send } = await reached(call, args.workspace_id);
    return args.webhook_id === undefined
      ? createWebhook(args, workspace, send)
      : changeWebhook(args, args.webhook_id, workspace, send);
  },
});

const deleteWebhook = tool({
  name: "delete_webhook",
  findWith: FIND_WEBHOOK,
  title: "Delete a webhook",
  description:
    "Deletes a webhook and its delivery log, only when the person asks. Nothing more is sent to it. Not for pausing one (save_webhook with enabled false does that), and not for deleting a post or a channel." +
    KEY_ONLY,
  scope: SCOPE,
  kind: "write",
  input: z.strictObject({
    workspace_id: workspaceId,
    idempotency_key: idempotencyKey,
    webhook_id: webhookId,
    version,
  }),
  output: z.object({ webhook_id: z.string() }),
  run: async (args, call) => {
    const { workspace, send } = await reached(call, args.workspace_id);
    const gone = dataOf(
      await send({
        method: "DELETE",
        path: pathOf(workspace, args.webhook_id),
        idempotencyKey: args.idempotency_key,
        ifMatch: `"${args.version}"`,
      }),
    );
    return { webhook_id: gone.id };
  },
});

const testWebhook = tool({
  name: "test_webhook",
  openWorld: true,
  findWith: FIND_WEBHOOK,
  shownBy: "list_webhooks",
  title: "Send a test event",
  description:
    "Sends one test event to a webhook now and answers how it went: a class and the HTTP status. Limited to a few each five minutes. Not for sending a real event again, and not for reading what the receiver answered." +
    KEY_ONLY,
  scope: SCOPE,
  kind: "create",
  input: z.strictObject({ workspace_id: workspaceId, webhook_id: webhookId }),
  output: z.object({ class: z.string(), status: z.number().optional() }),
  run: async (args, call) => {
    const { workspace, send } = await reached(call, args.workspace_id);
    const sent = dataOf(
      await send({ method: "POST", path: `${pathOf(workspace, args.webhook_id)}/test`, body: {} }),
    );
    const outcome = asRecord(sent.outcome);
    return { class: outcome.class, ...(outcome.status === undefined ? {} : { status: outcome.status }) };
  },
});

export const WEBHOOK_TOOLS: readonly ToolDef[] = [listWebhooks, saveWebhook, deleteWebhook, testWebhook];
