import { z } from "zod";

const grantSchema = z.object({
  id: z.string(),
  workspace_id: z.string(),
  workspace_name: z.string(),
  user_id: z.string(),
  user_name: z.string().nullable(),
  scopes: z.array(z.string()),
  granted_at: z.string(),
  last_used_at: z.string().nullable(),
  /** The grant holds the delete permission, and its person may no longer delete. */
  delete_not_live: z.boolean().optional(),
});
export const groupSchema = z.object({
  client_id: z.string(),
  name: z.string().nullable(),
  publisher_host: z.string().nullable(),
  verified: z.boolean(),
  grants: z.array(grantSchema),
});
export type AppGroup = z.infer<typeof groupSchema>;
export type AppGrant = z.infer<typeof grantSchema>;

export const revokedSchema = z.null();

export const MINE = "/api/me/connected-apps?scope=mine&limit=100";
export const MEMBERS = "/api/me/connected-apps?scope=workspace&limit=100";
export const revokeGrantPath = (id: string) => `/api/me/connected-apps/grants/${id}`;
export const revokeAppPath = (clientId: string) =>
  `/api/me/connected-apps/clients/${encodeURIComponent(clientId)}`;

/** The same app can come on two pages of the list: its grants are joined under one heading. */
export function mergedByApp(pages: readonly AppGroup[]): AppGroup[] {
  const apps = new Map<string, AppGroup>();
  for (const page of pages) {
    const known = apps.get(page.client_id);
    apps.set(
      page.client_id,
      known === undefined
        ? { ...page, grants: [...page.grants] }
        : { ...known, grants: [...known.grants, ...page.grants] },
    );
  }
  return [...apps.values()];
}
