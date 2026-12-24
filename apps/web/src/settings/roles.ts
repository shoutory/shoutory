import type { I18n } from "@lingui/core";
import { msg } from "@lingui/core/macro";
import { useMemo } from "react";
import { z } from "zod";
import { useLoad } from "../account/use-load";
import type { SelectOption } from "../ui/select";

// The names of the built-in roles, in both languages; a custom role shows the name its workspace gave it.
export const ROLES = {
  owner: msg({ id: "role.owner", message: "Owner" }),
  admin: msg({ id: "role.admin", message: "Admin" }),
  editor: msg({ id: "role.editor", message: "Editor" }),
  approver: msg({ id: "role.approver", message: "Approver" }),
  viewer: msg({ id: "role.viewer", message: "Viewer" }),
  member: msg({ id: "role.member", message: "Member" }),
} as const;

const roleRowSchema = z.object({
  id: z.string(),
  key: z.string(),
  name: z.string(),
  permissions: z.array(z.string()),
  custom: z.boolean(),
  member_count: z.number(),
  invitation_count: z.number(),
});
export const rolesSchema = z.array(roleRowSchema);
export type RoleRow = z.infer<typeof roleRowSchema>;

/** The name to show: a built-in role in the person's language, any other as its workspace named it. */
export function roleLabel(i18n: I18n, key: string, name: string): string {
  return Object.hasOwn(ROLES, key) ? i18n._(ROLES[key as keyof typeof ROLES]) : name;
}

/** The roles of an organization; three of them share their names with workspace roles. */
export const ORG_ROLES = {
  owner: ROLES.owner,
  admin: ROLES.admin,
  member: ROLES.member,
  billing: msg({ id: "org.members.role.billing", message: "Billing" }),
} as const;

// The server decides every change; the codes only limit what the pages offer.
const holdsAll = (held: readonly string[], wanted: readonly string[]): boolean =>
  wanted.every((code) => held.includes(code));
export const holdsStrictlyMore = (held: readonly string[], wanted: readonly string[]): boolean =>
  holdsAll(held, wanted) && !holdsAll(wanted, held);

/** Never the Owner, which moves only by transfer; a role whose codes the person lacks is not offered. */
const assignable = (rows: readonly RoleRow[], held: readonly string[]): RoleRow[] =>
  rows.filter((row) => row.key !== "owner" && holdsAll(held, row.permissions));

/**
 * The roles of a workspace, read once for the pickers. The rows are empty until the answer comes, and a picker waits
 * for `state.status` to be done: a role nobody has seen is never sent.
 */
export function useRoleRows(workspace: string, held: readonly string[]) {
  const { state, reload } = useLoad(rolesSchema, `/api/v1/workspaces/${workspace}/roles`);
  const rows = useMemo(() => (state.status === "done" ? assignable(state.data, held) : []), [state, held]);
  return { state, rows, reload };
}

export const roleOptions = (i18n: I18n, rows: readonly RoleRow[]): SelectOption[] =>
  rows.map((row) => ({ value: row.key, label: roleLabel(i18n, row.key, row.name) }));
