import type { MessageDescriptor } from "@lingui/core";
import { msg } from "@lingui/core/macro";
import type { Scope } from "@shoutory/core/authz/scopes";
import { z } from "zod";

export const keySchema = z.object({
  id: z.string(),
  public_id: z.string(),
  name: z.string(),
  scopes: z.array(z.string()),
  workspace_count: z.number(),
  expires_at: z.string().nullable(),
  never_expires_reason: z.string().nullable(),
  last_used_at: z.string().nullable(),
  revoked_at: z.string().nullable(),
  created_at: z.string(),
  creator_id: z.string().nullable(),
  creator_name: z.string().nullable(),
});
export type ApiKeyRow = z.infer<typeof keySchema>;

export const createdSchema = z.object({ id: z.string(), key: z.string(), public_id: z.string() });
export const revokedSchema = z.null();

export const keysPath = (workspace: string) => `/api/v1/workspaces/${workspace}/api-keys?limit=100`;
export const createPath = (organization: string) => `/api/v1/organizations/${organization}/api-keys`;
export const revokePath = (key: string) => `/api/v1/api-keys/${key}`;

export type KeyState = "active" | "expired" | "revoked";

export function stateOf(row: ApiKeyRow, now: number): KeyState {
  if (row.revoked_at !== null) return "revoked";
  return row.expires_at !== null && Date.parse(row.expires_at) <= now ? "expired" : "active";
}

/** What a person sees of a key after it is made: the start of its public id, never anything that could be used. */
export const prefixOf = (row: Pick<ApiKeyRow, "public_id">): string => `shy_${row.public_id.slice(0, 6)}`;

// The scopes in plain words, in groups. The catalog itself lives in core; a scope missing here shows its code.
export const SCOPE_GROUPS: readonly { id: string; title: MessageDescriptor; scopes: readonly Scope[] }[] = [
  {
    id: "read",
    title: msg({ id: "api_keys.group.read", message: "Read" }),
    scopes: [
      "posts:read",
      "channels:read",
      "media:read",
      "inbox:read",
      "inbox:read_dm",
      "analytics:read",
      "requests:read",
    ],
  },
  {
    id: "write",
    title: msg({ id: "api_keys.group.write", message: "Write posts" }),
    scopes: ["drafts:create", "posts:create", "posts:schedule", "posts:delete"],
  },
  {
    id: "manage",
    title: msg({ id: "api_keys.group.manage", message: "Manage" }),
    scopes: ["channels:manage", "webhooks:manage", "approvals:decide"],
  },
];

export const SCOPE_NAMES: Record<Scope, MessageDescriptor> = {
  "posts:read": msg({ id: "api_keys.scope.posts_read", message: "Read posts" }),
  "channels:read": msg({ id: "api_keys.scope.channels_read", message: "Read channels" }),
  "media:read": msg({ id: "api_keys.scope.media_read", message: "Read the media library" }),
  "inbox:read": msg({ id: "api_keys.scope.inbox_read", message: "Read the inbox" }),
  "inbox:read_dm": msg({ id: "api_keys.scope.inbox_read_dm", message: "Read direct messages" }),
  "analytics:read": msg({ id: "api_keys.scope.analytics_read", message: "Read analytics" }),
  "requests:read": msg({ id: "api_keys.scope.requests_read", message: "Read the log of API requests" }),
  "drafts:create": msg({ id: "api_keys.scope.drafts_create", message: "Create drafts" }),
  "posts:create": msg({ id: "api_keys.scope.posts_create", message: "Create posts" }),
  "posts:schedule": msg({ id: "api_keys.scope.posts_schedule", message: "Schedule posts" }),
  "posts:delete": msg({ id: "api_keys.scope.posts_delete", message: "Delete posts" }),
  "channels:manage": msg({
    id: "api_keys.scope.channels_manage",
    message: "Connect and disconnect channels",
  }),
  "webhooks:manage": msg({ id: "api_keys.scope.webhooks_manage", message: "Manage webhooks" }),
  "approvals:decide": msg({
    id: "api_keys.scope.approvals_decide",
    message: "Approve or reject posts that wait for approval",
  }),
};

export const EXPIRIES = ["30", "90", "364", "never"] as const;
export type Expiry = (typeof EXPIRIES)[number];
export const DEFAULT_EXPIRY: Expiry = "90";

/** A day count from now; a year is 364 days so the server's one-year bound holds whatever the clocks say. */
export const expiryAt = (days: string, now: number): string =>
  new Date(now + Number(days) * 86_400_000).toISOString();
