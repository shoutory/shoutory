import { z } from "zod";

// What the server answers for the notification settings of one member in one workspace. The names of the target kinds
// come from the server, so no screen holds them.
export const GROUPS = [
  "approval_requests",
  "approval_results",
  "published",
  "post_failed",
  "post_missed",
  "post_held",
  "needs_check",
  "channel_access",
  "feed_stopped",
  "webhooks",
  "ai_key",
] as const;
export type Group = (typeof GROUPS)[number];
// Only the writing features raise the AI key group, so it is offered only where they are on.
export const offered = (group: Group, aiWriting: boolean): boolean => aiWriting || group !== "ai_key";
// A published post is told to its author alone, so a team chat cannot take that group.
export const TARGET_GROUPS = GROUPS.filter((group) => group !== "published");
export type Channel = "in_app" | "email" | "digest";

export const preferencesSchema = z.object({
  groups: z.array(
    z.object({
      event_group: z.enum(GROUPS),
      in_app: z.boolean(),
      email: z.boolean(),
      digest: z.boolean(),
      default_in_app: z.boolean(),
      default_email: z.boolean(),
      default_digest: z.boolean(),
    }),
  ),
  target_kinds: z.array(z.object({ kind: z.string(), name: z.string() })),
  digest: z.object({
    frequency: z.enum(["daily", "weekly"]).nullable(),
    local_time: z.string().nullable(),
    zone: z.string().nullable(),
    workspace_zone: z.string(),
    last_state: z.enum(["queued", "sent", "failed"]).nullable(),
  }),
});
export type Preferences = z.infer<typeof preferencesSchema>;

export const preferencesPath = (workspace: string) =>
  `/api/v1/workspaces/${workspace}/notification-preferences`;
