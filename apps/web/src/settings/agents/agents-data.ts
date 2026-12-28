import type { MessageDescriptor } from "@lingui/core";
import { msg } from "@lingui/core/macro";
import { z } from "zod";
import { appOrigins } from "../../features/developers/app-origins";

export const KINDS = ["create_draft", "schedule", "publish_now", "delete"] as const;
export type Kind = (typeof KINDS)[number];

export const policySchema = z.object({
  id: z.string(),
  kind: z.enum(["key", "app"]),
  name: z.string(),
  mode: z.enum(["bounded", "supervised"]),
  daily_post_cap: z.number(),
  allowed_kinds: z.array(z.string()),
  version: z.number(),
  posts_used_today: z.number(),
  // Where posts of this agent wait for approval.
  approval_origins: appOrigins,
  // What tells two agents of one name apart: a key's public part, or who connected an app and when.
  public_id: z.string().nullable(),
  holder_name: z.string().nullable(),
  granted_at: z.string().nullable(),
});
export type Policy = z.infer<typeof policySchema>;
export const savedSchema = z.object({ version: z.number() });

export const policiesPath = (workspace: string) => `/api/v1/workspaces/${workspace}/agent-policies`;
export const policyPath = (workspace: string, policy: string) => `${policiesPath(workspace)}/${policy}`;

export const KIND_NAMES: Record<Kind, MessageDescriptor> = {
  create_draft: msg({ id: "agents.policy.kind.create_draft", message: "Write drafts" }),
  schedule: msg({ id: "agents.policy.kind.schedule", message: "Schedule posts" }),
  publish_now: msg({ id: "agents.policy.kind.publish_now", message: "Publish at once" }),
  delete: msg({ id: "agents.policy.kind.delete", message: "Delete posts" }),
};

export type Meter = "within" | "at_cap" | "over";

export function meterOf(policy: Pick<Policy, "daily_post_cap" | "posts_used_today">): Meter {
  if (policy.posts_used_today > policy.daily_post_cap) return "over";
  return policy.posts_used_today === policy.daily_post_cap ? "at_cap" : "within";
}

const MAX_CAP = 1000;

/** A cap typed by a person: whole digits from 0 to the most the server takes, or nothing usable. */
export function parseCap(text: string): number | null {
  if (!/^\d{1,4}$/.test(text.trim())) return null;
  const cap = Number(text.trim());
  return cap <= MAX_CAP ? cap : null;
}

export const sameKinds = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && [...a].sort().join() === [...b].sort().join();
