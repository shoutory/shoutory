import { i18n } from "@lingui/core";
import { useMatch, useParams, useRouteLoaderData, useSearchParams } from "react-router";
import { z } from "zod";
import { appOrigins } from "../features/developers/app-origins";
import { ApiError, request, requestPages } from "../http/client";
import { loadReasonWords } from "../i18n/reason-words";

const organization = z.object({
  id: z.string(),
  name: z.string(),
  slug: z.string(),
  type: z.enum(["agency", "team", "personal"]),
  org_role: z.string(),
  // Whether the person may add a model server here: only an Owner or Admin, where the build allows it.
  can_add_ai_servers: z.boolean().default(false),
});
const workspace = z.object({
  id: z.string(),
  organization_id: z.string(),
  name: z.string(),
  slug: z.string(),
  role: z.string(),
  // The role's name for display, and the codes it holds: what the screens show or hide by, never the role's name.
  role_name: z.string(),
  permissions: z.array(z.string()),
  // Where posts of the person's own keys and apps would wait for approval; empty when none would.
  app_approval_origins: appOrigins,
  archived_at: z.string().nullable(),
  // Set after a backup is restored, until someone has checked the coming posts: nothing is posted while it is.
  restore_hold_at: z.string().nullable().default(null),
  avatar: z.string().nullable(),
  // Whether the writing features are on here: every screen that shows a part of them reads this.
  ai_writing: z.boolean().default(false),
  // Carried on the workspace because a member of only this workspace never sees its organization.
  organization_type: z.enum(["agency", "team", "personal"]),
});

export type Organization = z.infer<typeof organization>;
export type Workspace = z.infer<typeof workspace>;

// The notice to everyone, or null: its words and when it ends.
const notice = z.object({ text: z.string(), ends_at: z.iso.datetime() }).nullable();
export type Notice = z.infer<typeof notice>;

// A failed admin read is kept as the error, never taken as "not an admin".
export type ShellData =
  | { organizations: Organization[]; workspaces: Workspace[]; admin: boolean | ApiError; notice: Notice }
  | { error: ApiError };

export const isUnknownWorkspace = (data: ShellData, id: string | undefined): boolean =>
  id !== undefined &&
  !("error" in data) &&
  data.workspaces.length > 0 &&
  !data.workspaces.some((w) => w.id === id);

// A person with a seat in a workspace only has no seat in its organization, so the organization list does not hold it;
// the workspaces they reach name it too, and the server decides whether they may open it.
export const isUnknownOrganization = (data: ShellData, id: string | undefined): boolean =>
  !("error" in data) &&
  !data.organizations.some((org) => org.id === id && org.type !== "personal") &&
  !data.workspaces.some((w) => w.organization_id === id && w.organization_type !== "personal");

export const SHELL_ROUTE_ID = "shell";

const LIMIT = "?limit=100";

export const adminAnswer = z.object({ admin: z.boolean(), notice: notice.default(null) });

// The admin read never fails the shell: the error is kept for the admin screens to show.
async function readAdmin(): Promise<{ admin: boolean | ApiError; notice: Notice }> {
  try {
    return await request(adminAnswer, "/api/v1/instance/admin");
  } catch (error) {
    if (error instanceof ApiError && error.state === "session_expired") throw error;
    if (error instanceof ApiError) return { admin: error, notice: null };
    throw error;
  }
}

export async function shellLoader(): Promise<ShellData> {
  try {
    const [organizations, workspaces, instance] = await Promise.all([
      requestPages(z.array(organization), `/api/v1/organizations${LIMIT}`),
      requestPages(z.array(workspace), `/api/v1/workspaces${LIMIT}`),
      readAdmin(),
      // So a refusal on any screen of the shell has its words at once.
      loadReasonWords(i18n.locale === "ar" ? "ar" : "en"),
    ]);
    return { organizations, workspaces, ...instance };
  } catch (error) {
    if (error instanceof ApiError && error.state !== "session_expired") return { error };
    throw error;
  }
}

export const useShellData = (): ShellData => {
  const data = useRouteLoaderData<ShellData>(SHELL_ROUTE_ID);
  if (!data) throw new Error("the shell data is read outside the shell");
  return data;
};

/**
 * The workspace the frame is about: the one in the path, or, on the page a provider sends the person back to, the one
 * named in its address when it is one of theirs.
 */
export function useShellWorkspace(): string | undefined {
  const { ws } = useParams();
  const connected = useMatch("/connect/result");
  const [params] = useSearchParams();
  const data = useShellData();
  if (ws !== undefined || !connected) return ws;
  const asked = params.get("workspace");
  return "error" in data ? undefined : data.workspaces.find((one) => one.id === asked)?.id;
}

/** Whether the person's role in this workspace holds the permission code, as the server answered it. */
export function useCan(workspace: string, permission: string): boolean {
  const data = useShellData();
  const held = "error" in data ? undefined : data.workspaces.find((one) => one.id === workspace)?.permissions;
  return held?.includes(permission) ?? false;
}

export function useAiWriting(workspace: string): boolean {
  const data = useShellData();
  return !("error" in data) && data.workspaces.some((one) => one.id === workspace && one.ai_writing);
}

/** The share links page holds the review links and the client links, each with its own permission. */
export function useCanOpenShareLinks(workspace: string): boolean {
  const portal = useCan(workspace, "portal.manage");
  return useCan(workspace, "share.manage") || portal;
}

/** Whether the workspace belongs to an organization that has clients: a personal one has none. */
export function useSharesWithClients(workspace: string): boolean {
  const data = useShellData();
  const type =
    "error" in data ? undefined : data.workspaces.find((one) => one.id === workspace)?.organization_type;
  return type !== undefined && type !== "personal";
}

/** Whether the person's role in this workspace may write posts, and so what groups them. */
export const useCanEditPosts = (workspace: string): boolean => useCan(workspace, "posts.edit");
