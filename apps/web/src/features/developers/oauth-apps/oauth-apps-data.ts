import { z } from "zod";

export const appSchema = z.object({
  client_id: z.string(),
  name: z.string().nullable(),
  redirect_uris: z.array(z.string()),
  application_type: z.string().nullable(),
  created_at: z.string(),
  connections: z.number(),
});
export type OAuthApp = z.infer<typeof appSchema>;

export const createdSchema = z.object({ client_id: z.string() });
export const deletedSchema = z.null();

export const appsPath = (workspace: string) => `/api/v1/workspaces/${workspace}/oauth-apps`;
export const appPath = (clientId: string) => `/api/v1/oauth-apps/${encodeURIComponent(clientId)}`;

/** One address per line; blank lines are dropped, so a trailing newline is not an empty address. */
export const addressesOf = (text: string): string[] =>
  text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "");

export type Kind = "web" | "native";
