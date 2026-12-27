import { msg } from "@lingui/core/macro";
import { z } from "zod";

export const endpointSchema = z.object({
  id: z.string(),
  url: z.string(),
  event_types: z.array(z.string()),
  status: z.enum(["active", "disabled_failures", "disabled_by_user"]),
  consecutive_failures: z.number(),
  version: z.number(),
  overlap_until: z.string().nullable(),
  last_response: z.object({ class: z.string(), status: z.number().nullable(), at: z.string() }).nullable(),
});
export type Endpoint = z.infer<typeof endpointSchema>;

/** The answer of a call that may make a secret: the secret is in it once and nowhere else. */
export const savedSchema = z.object({
  secret: z.string().optional(),
  notes: z.array(z.string()).optional(),
});
export type Saved = z.infer<typeof savedSchema>;

export const eventTypeSchema = z.object({ name: z.string(), group: z.string() });
export type EventType = z.infer<typeof eventTypeSchema>;

export const outcomeSchema = z.object({
  outcome: z.object({
    class: z.string(),
    status: z.number().optional(),
    location_host: z.string().optional(),
    excerpt: z.string(),
  }),
});
export type Outcome = z.infer<typeof outcomeSchema>["outcome"];

export const deletedSchema = z.object({ id: z.string() });

export const endpointsPath = (workspace: string) => `/api/v1/workspaces/${workspace}/webhook-endpoints`;
export const endpointPath = (workspace: string, id: string) =>
  `${endpointsPath(workspace)}/${encodeURIComponent(id)}`;
export const eventTypesPath = (workspace: string) => `/api/v1/workspaces/${workspace}/webhook-event-types`;

/** The version the change was made against, as the server's `If-Match` asks. */
export const ifMatch = (version: number) => ({ "If-Match": `"${version}"` });

export const GROUP_NAMES = {
  operation: msg({ id: "webhooks.group.operation", message: "Publishing" }),
  approval: msg({ id: "webhooks.group.approval", message: "Approvals" }),
  post: msg({ id: "webhooks.group.post", message: "Posts and edits" }),
  channel: msg({ id: "webhooks.group.channel", message: "Channels" }),
} as const;

export const EVENT_NAMES = {
  "operation.published": msg({ id: "webhooks.event.published", message: "A post part was published" }),
  "operation.failed": msg({ id: "webhooks.event.failed", message: "A post part failed to publish" }),
  "operation.cancelled": msg({ id: "webhooks.event.cancelled", message: "A post part was cancelled" }),
  "operation.missed": msg({
    id: "webhooks.event.missed",
    message: "A send, change or removal missed its time",
  }),
  "operation.superseded_after_unknown_outcome": msg({
    id: "webhooks.event.superseded",
    message: "A post part was replaced after an unclear result",
  }),
  "operation.needs_human": msg({
    id: "webhooks.event.needs_human",
    message: "A post part needs a person to decide",
  }),
  "operation.unknown_external_state": msg({
    id: "webhooks.event.unclear",
    message: "It is not confirmed whether a post part went out",
  }),
  "operation.unverified": msg({
    id: "webhooks.event.unverified",
    message: "A post part was accepted but could not be checked",
  }),
  "approval.requested": msg({ id: "webhooks.event.approval_requested", message: "Approval requested" }),
  "approval.decided": msg({
    id: "webhooks.event.approval_decided",
    message: "Approval decided (approved, rejected or changes requested)",
  }),
  "post.created": msg({ id: "webhooks.event.post_created", message: "A post was created" }),
  "post.scheduled": msg({ id: "webhooks.event.post_scheduled", message: "A post was scheduled" }),
  "post.partially_published": msg({
    id: "webhooks.event.post_partial",
    message: "Only some parts of a post were published",
  }),
  "post.edit_published": msg({
    id: "webhooks.event.edit_published",
    message: "An edit of a published post went out",
  }),
  "post.edit_failed": msg({ id: "webhooks.event.edit_failed", message: "An edit failed" }),
  "post.deleted": msg({ id: "webhooks.event.post_deleted", message: "A published post was deleted" }),
  "post.delete_failed": msg({ id: "webhooks.event.delete_failed", message: "Deleting a post failed" }),
  "channel.connected": msg({ id: "webhooks.event.channel_connected", message: "A channel was connected" }),
  "channel.updated": msg({ id: "webhooks.event.channel_updated", message: "A channel changed" }),
  "channel.disconnected": msg({
    id: "webhooks.event.channel_disconnected",
    message: "A channel was disconnected",
  }),
  "channel.needs_reconnect": msg({
    id: "webhooks.event.channel_reconnect",
    message: "A channel needs to be reconnected",
  }),
} as const;
