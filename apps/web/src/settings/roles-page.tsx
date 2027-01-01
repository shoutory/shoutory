import { Trans, useLingui } from "@lingui/react/macro";
import { useState } from "react";
import { useParams } from "react-router";
import { z } from "zod";
import { useLoad } from "../account/use-load";
import { useStepUp } from "../auth/step-up";
import { type ApiError, request } from "../http/client";
import { type FormatPrefs, formatNumber } from "../i18n/i18n";
import { NotFoundPage } from "../pages/system-pages";
import { useShellData, type Workspace } from "../shell/shell-data";
import { Button } from "../ui/button";
import { ConfirmChange, Listed, useHeadingFocus } from "../ui/change-actions";
import { DirText } from "../ui/dir-text";
import { EmptyState } from "../ui/empty-state";
import { LocalizedNumber, useFormatPrefs } from "../ui/localized";
import { blankDraft, cloneOf, type Draft, RoleEditor } from "./role-editor";
import { holdsStrictlyMore, type RoleRow, roleLabel, rolesSchema } from "./roles";

const nothing = z.null();

function inUseCopy(role: RoleRow, prefs: FormatPrefs) {
  return (error: ApiError) => {
    if (error.details?.reason !== "role_in_use") return undefined;
    const members = formatNumber(role.member_count, prefs);
    const invitations = formatNumber(role.invitation_count, prefs);
    return {
      what: <Trans id="roles.in_use.what">This role is still in use</Trans>,
      meaning: (
        <Trans id="roles.in_use.meaning">
          Members holding it: {members}. Pending invitations naming it: {invitations}. It may also be named in
          an approval step. Move them to another role first.
        </Trans>
      ),
    };
  };
}

function RoleActions({
  role,
  held,
  onEdit,
  onClone,
  onArchive,
}: {
  role: RoleRow;
  held: readonly string[];
  onEdit: () => void;
  onClone: () => void;
  onArchive: () => void;
}) {
  const { i18n } = useLingui();
  const label = roleLabel(i18n, role.key, role.name);
  // A built-in role never changes; a custom one only for someone who holds every one of its codes and more.
  const changeable = role.custom && holdsStrictlyMore(held, role.permissions);
  const named = (
    <span className="sr-only">
      {" "}
      <DirText>{label}</DirText>
    </span>
  );
  return (
    <div className="flex flex-wrap gap-2">
      {changeable ? (
        <Button data-testid={`role-edit-${role.key}`} onPress={onEdit}>
          <Trans id="roles.edit">Edit</Trans>
          {named}
        </Button>
      ) : null}
      <Button data-testid={`role-clone-${role.key}`} onPress={onClone}>
        <Trans id="roles.clone">Clone</Trans>
        {named}
      </Button>
      {changeable ? (
        <Button data-testid={`role-archive-${role.key}`} onPress={onArchive}>
          <Trans id="roles.archive">Archive</Trans>
          {named}
        </Button>
      ) : null}
    </div>
  );
}

function RolesTable({
  roles,
  held,
  onEdit,
  onClone,
  onArchive,
}: {
  roles: RoleRow[];
  held: readonly string[];
  onEdit: (role: RoleRow) => void;
  onClone: (role: RoleRow) => void;
  onArchive: (role: RoleRow) => void;
}) {
  const { t, i18n } = useLingui();
  return (
    <div className="relative overflow-x-auto" data-testid="roles-scroll">
      <table aria-label={t({ id: "roles.title", message: "Roles" })} className="w-full text-start">
        <thead>
          <tr>
            <th className="pe-5 text-start">
              <Trans id="roles.col_role">Role</Trans>
            </th>
            <th className="pe-5 text-start">
              <Trans id="roles.col_permissions">Permissions</Trans>
            </th>
            <th className="pe-5 text-start">
              <Trans id="roles.col_members">Members</Trans>
            </th>
            <th className="pe-5 text-start">
              <Trans id="roles.col_invitations">Invitations</Trans>
            </th>
            <th className="sr-only">
              <Trans id="members.col_actions">Actions</Trans>
            </th>
          </tr>
        </thead>
        <tbody>
          {roles.map((role) => (
            <tr key={role.id}>
              <td className="py-2 pe-5">
                <div className="min-w-40 max-w-80 break-words">
                  <DirText>{roleLabel(i18n, role.key, role.name)}</DirText>
                  {role.custom ? null : (
                    <p className="text-sm text-text-muted">
                      <Trans id="roles.built_in">Built in</Trans>
                    </p>
                  )}
                </div>
              </td>
              <td className="py-2 pe-5">
                <LocalizedNumber value={role.permissions.length} />
              </td>
              <td className="py-2 pe-5">
                <LocalizedNumber value={role.member_count} />
              </td>
              <td className="py-2 pe-5">
                <LocalizedNumber value={role.invitation_count} />
              </td>
              <td className="py-2">
                <RoleActions
                  role={role}
                  held={held}
                  onEdit={() => onEdit(role)}
                  onClone={() => onClone(role)}
                  onArchive={() => onArchive(role)}
                />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function ArchiveRole({
  workspace,
  role,
  onClose,
  onArchived,
}: {
  workspace: Workspace;
  role: RoleRow | null;
  onClose: () => void;
  onArchived: () => void;
}) {
  const stepUp = useStepUp();
  const prefs = useFormatPrefs();
  const members = formatNumber(role?.member_count ?? 0, prefs);
  const invitations = formatNumber(role?.invitation_count ?? 0, prefs);
  const archived = role?.name ?? "";
  const run = async () => {
    await stepUp(() =>
      request(nothing, `/api/v1/workspaces/${workspace.id}/roles/${role?.id}`, { method: "DELETE" }),
    );
  };
  return (
    <ConfirmChange
      title={
        <Trans id="roles.archive_title">
          Archive <DirText>{archived}</DirText>?
        </Trans>
      }
      label={<Trans id="roles.archive">Archive</Trans>}
      isOpen={role !== null}
      onClose={onClose}
      run={run}
      onDone={onArchived}
      {...(role ? { copyFor: inUseCopy(role, prefs) } : {})}
    >
      <Trans id="roles.archive_impact">
        Members holding it: {members}. Pending invitations naming it: {invitations}. An archived role can no
        longer be given, and it cannot be archived while it is in use.
      </Trans>
    </ConfirmChange>
  );
}

function ManageRoles({ workspace, heading }: { workspace: Workspace; heading: { move: () => void } }) {
  const { i18n, t } = useLingui();
  const { state, reload, refresh } = useLoad(rolesSchema, `/api/v1/workspaces/${workspace.id}/roles`);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [archiving, setArchiving] = useState<RoleRow | null>(null);
  const clone = (role: RoleRow) => {
    const name = roleLabel(i18n, role.key, role.name);
    setDraft(
      cloneOf(t({ id: "roles.copy_name", message: `${name} copy` }), role.permissions, workspace.permissions),
    );
  };
  return (
    <>
      <Listed state={state} reload={reload} shape="table" reserve="min-h-56">
        {(roles) => (
          <>
            <RolesTable
              roles={roles}
              held={workspace.permissions}
              onEdit={(role) =>
                setDraft({ mode: "edit", id: role.id, name: role.name, codes: role.permissions })
              }
              onClone={clone}
              onArchive={setArchiving}
            />
            {roles.some((role) => role.custom) ? (
              <div className="flex">
                <Button rank="primary" data-testid="role-new" onPress={() => setDraft(blankDraft())}>
                  <Trans id="roles.new">New role</Trans>
                </Button>
              </div>
            ) : (
              <EmptyState
                kind="first-use"
                title={<Trans id="roles.empty_title">No custom roles yet</Trans>}
                action={{
                  label: t({ id: "roles.new", message: "New role" }),
                  onPress: () => setDraft(blankDraft()),
                  testId: "role-new",
                }}
              >
                <Trans id="roles.empty_body">
                  Clone a built-in role and take away what it does not need, or start from nothing.
                </Trans>
              </EmptyState>
            )}
          </>
        )}
      </Listed>
      <RoleEditor
        workspace={workspace}
        draft={draft}
        onClose={() => setDraft(null)}
        onSaved={() => {
          refresh();
          heading.move();
        }}
      />
      <ArchiveRole
        workspace={workspace}
        role={archiving}
        onClose={() => setArchiving(null)}
        onArchived={() => {
          refresh();
          heading.move();
        }}
      />
    </>
  );
}

function Roles({ workspace }: { workspace: Workspace }) {
  const heading = useHeadingFocus();
  return (
    <>
      <h1 ref={heading.ref} tabIndex={-1} className="font-heading text-2xl outline-none">
        <Trans id="roles.title">Roles</Trans>
      </h1>
      {workspace.permissions.includes("settings.manage") ? (
        <ManageRoles workspace={workspace} heading={heading} />
      ) : (
        <p>
          <Trans id="roles.need_admin">
            You need the permission to manage settings, members and approval policy to manage roles. Ask an
            owner or admin of this workspace.
          </Trans>
        </p>
      )}
    </>
  );
}

export function RolesPage() {
  const { ws } = useParams();
  const data = useShellData();
  if ("error" in data)
    return (
      <h1 className="font-heading text-2xl">
        <Trans id="roles.title">Roles</Trans>
      </h1>
    );
  const workspace = data.workspaces.find((candidate) => candidate.id === ws);
  if (!workspace || workspace.organization_type === "personal") return <NotFoundPage />;
  return <Roles workspace={workspace} />;
}
