import type { OAuthWorld, User } from "./oauth-world.js";
import { addOrganizationMember, addWorkspaceMember, seedOrganization, seedWorkspace } from "./tenancy.js";

export const orgAi = (org: string) => `/api/v1/organizations/${org}/ai`;
export const workspaceAi = (ws: string) => `/api/v1/workspaces/${ws}/ai`;

/** A request by a signed-in person, on the world's app unless another is given. */
export const ask = (
  w: Pick<OAuthWorld, "fx">,
  who: User,
  method: string,
  path: string,
  body?: unknown,
  app?: OAuthWorld["fx"]["app"],
) =>
  w.fx.request(
    path,
    { method, headers: { cookie: who.cookie }, ...(body === undefined ? {} : { body }) },
    app,
  );

export const dataOf = async (answer: Response) =>
  ((await answer.clone().json()) as { data?: Record<string, unknown> }).data ?? {};

/** An organization and a workspace of their own, so no row of one test meets another's key or limit. */
export async function freshTenant(w: OAuthWorld): Promise<{ org: string; ws: string }> {
  const org = await seedOrganization(w.fx, w.owner.id);
  const ws = await seedWorkspace(w.fx, org);
  await addWorkspaceMember(w.fx, ws, w.owner.id, "owner");
  return { org, ws };
}

export async function seat(
  w: OAuthWorld,
  tenant: { org: string; ws: string },
  who: User,
  role: "admin" | "editor" | "approver" | "viewer" | "org-member",
): Promise<void> {
  if (role === "org-member") await addOrganizationMember(w.fx, tenant.org, who.id, "member");
  else await addWorkspaceMember(w.fx, tenant.ws, who.id, role);
}
