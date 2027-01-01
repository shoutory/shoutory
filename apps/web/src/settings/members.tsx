import { Trans, useLingui } from "@lingui/react/macro";
import { type ReactNode, useRef, useState } from "react";
import { useNavigate, useParams, useRevalidator, useRouteLoaderData } from "react-router";
import { z } from "zod";
import { useLoad } from "../account/use-load";
import { shellCopy } from "../auth/auth-copy";
import { useStepUp } from "../auth/step-up";
import { type ApiError, request, requestPages } from "../http/client";
import { NotFoundPage } from "../pages/system-pages";
import { SESSION_ROUTE_ID, type Session } from "../session/session";
import { useShellData, type Workspace } from "../shell/shell-data";
import { Button } from "../ui/button";
import { ConfirmChange, changeCopy, Listed, useChange, useHeadingFocus } from "../ui/change-actions";
import { type Column, DataTable } from "../ui/data-table";
import { DirText } from "../ui/dir-text";
import { ErrorPanel } from "../ui/error-panel";
import { Select } from "../ui/select";
import { Invitations } from "./invitations";
import { InviteButton } from "./invite";
import { ApprovalSwitch, WithApprovalNote } from "./member-approval";
import { holdsStrictlyMore, type RoleRow, roleLabel, roleOptions, useRoleRows } from "./roles";

export const membersSchema = z.array(
  z.object({
    user_id: z.string(),
    name: z.string(),
    role: z.string(),
    role_name: z.string(),
    permissions: z.array(z.string()),
    status: z.string(),
    needs_approval: z.boolean(),
    switchable: z.boolean(),
  }),
);
export type Member = z.infer<typeof membersSchema>[number];

// The one code only an Owner holds: it marks who may hand the workspace on and who cannot leave it.
const OWNER_CODE = "workspace.danger";

interface Actor {
  readonly workspace: Workspace;
  /** The roles the person may give, from the server, and whether that read has answered. */
  readonly roles: readonly RoleRow[];
  readonly rolesStatus: "loading" | "done" | "failed";
  readonly me: string | undefined;
  readonly refresh: () => void;
  readonly refreshAll: () => void;
  readonly focusHeading: () => void;
}

const whenForbidden = (actor: Actor) => (error: ApiError) => {
  if (error.state === "forbidden") actor.refreshAll();
};

const changed = z.object({ user_id: z.string(), role: z.string() });

function RoleCell({ member, actor }: { member: Member; actor: Actor }) {
  const { t, i18n } = useLingui();
  const stepUp = useStepUp();
  const chosen = useRef(member.role);
  const change = useChange(async () => {
    // Read once, so a replay after the password check sends the role that was chosen.
    const role = chosen.current;
    const path = `/api/v1/workspaces/${actor.workspace.id}/members/${member.user_id}`;
    await stepUp(() => request(changed, path, { method: "PATCH", body: { role_key: role } }));
    actor.refresh();
  }, whenForbidden(actor));
  const { name } = member;
  const label = t({ id: "members.role_of", message: `Role of ${name}` });
  const waiting = actor.rolesStatus !== "done";
  const saving = waiting
    ? actor.rolesStatus === "loading"
      ? t({ id: "invite.roles_loading", message: "Loading roles…" })
      : t({ id: "invite.roles_failed", message: "The roles could not be loaded." })
    : t({ id: "members.saving", message: "Saving the new role…" });
  const current = { value: member.role, label: roleLabel(i18n, member.role, member.role_name) };
  const offered = roleOptions(i18n, actor.roles);
  const options = offered.some((option) => option.value === current.value) ? offered : [current, ...offered];
  return (
    <>
      <Select
        hideLabel
        label={label}
        value={member.role}
        options={options}
        unavailable={change.pending || waiting}
        reason={saving}
        onChange={(role) => {
          chosen.current = role;
          void change.run();
        }}
      />
      {change.failure ? (
        <ErrorPanel focusOnMount error={change.failure} {...changeCopy(change.failure)} />
      ) : null}
    </>
  );
}

const nothing = z.null();

function RowAction({
  actor,
  testId,
  label,
  title,
  body,
  run,
}: {
  actor: Actor;
  testId: string;
  label: ReactNode;
  title: ReactNode;
  body: ReactNode;
  run: () => Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  const [declined, setDeclined] = useState<ApiError | null>(null);
  return (
    <>
      <Button
        data-testid={testId}
        onPress={() => {
          setDeclined(null);
          setOpen(true);
        }}
      >
        {label}
      </Button>
      {declined ? <ErrorPanel focusOnMount error={declined} {...changeCopy(declined)} /> : null}
      <ConfirmChange
        title={title}
        label={label}
        isOpen={open}
        onClose={() => setOpen(false)}
        run={run}
        onDone={actor.focusHeading}
        onFailure={whenForbidden(actor)}
        onDeclined={setDeclined}
      >
        {body}
      </ConfirmChange>
    </>
  );
}

function RemoveCell({ member, actor }: { member: Member; actor: Actor }) {
  const stepUp = useStepUp();
  const { name } = member;
  const run = async () => {
    const path = `/api/v1/workspaces/${actor.workspace.id}/members/${member.user_id}`;
    await stepUp(() => request(nothing, path, { method: "DELETE" }));
    actor.refresh();
  };
  return (
    <RowAction
      actor={actor}
      testId="member-remove"
      label={<Trans id="members.remove">Remove</Trans>}
      title={
        <Trans id="members.remove_title">
          Remove <DirText>{name}</DirText>?
        </Trans>
      }
      body={
        <Trans id="members.remove_body">
          They lose access to this workspace now. You can invite them again.
        </Trans>
      }
      run={run}
    />
  );
}

function MakeOwnerCell({ member, actor }: { member: Member; actor: Actor }) {
  const stepUp = useStepUp();
  const revalidator = useRevalidator();
  const { name } = member;
  const run = async () => {
    const path = `/api/v1/workspaces/${actor.workspace.id}/members/${member.user_id}`;
    await stepUp(() => request(changed, path, { method: "PATCH", body: { role_key: "owner" } }));
    actor.refresh();
    // The caller is an Admin now: the shell's role decides what this page offers.
    void revalidator.revalidate();
  };
  return (
    <RowAction
      actor={actor}
      testId="member-make-owner"
      label={<Trans id="members.make_owner">Make Owner</Trans>}
      title={
        <Trans id="members.make_owner_title">
          Make <DirText>{name}</DirText> the Owner?
        </Trans>
      }
      body={
        <Trans id="members.make_owner_body">
          <DirText>{name}</DirText> becomes the Owner of this workspace and you become an Admin. Only the new
          Owner can undo this.
        </Trans>
      }
      run={run}
    />
  );
}

function LeaveWorkspace({ workspace }: { workspace: Workspace }) {
  const navigate = useNavigate();
  const revalidator = useRevalidator();
  const [open, setOpen] = useState(false);
  const { name } = workspace;
  const run = async () => {
    await request(nothing, `/api/v1/workspaces/${workspace.id}/members/me/leave`, { method: "POST" });
    // The start page picks from the lists the frame holds, so they are read again before going there.
    await revalidator.revalidate();
    await navigate("/");
  };
  return (
    <>
      <Button onPress={() => setOpen(true)}>
        <Trans id="members.leave">Leave workspace</Trans>
      </Button>
      <ConfirmChange
        title={
          <Trans id="members.leave_title">
            Leave <DirText>{name}</DirText>?
          </Trans>
        }
        label={<Trans id="members.leave_confirm">Leave</Trans>}
        isOpen={open}
        onClose={() => setOpen(false)}
        run={run}
      >
        <Trans id="members.leave_body">
          You lose access to this workspace now. An owner or admin can invite you again.
        </Trans>
      </ConfirmChange>
    </>
  );
}

/** What the person looking may do with one member's row. */
function reachOf(member: Member, actor: Actor) {
  const self = member.user_id === actor.me;
  return {
    self,
    isOwner: member.permissions.includes(OWNER_CODE),
    // Someone whose codes are a strict subset of the person's own: never an equal peer, never someone above.
    below: !self && holdsStrictlyMore(actor.workspace.permissions, member.permissions),
    // Only the stored Owner may hand the workspace on; an organization admin is never one here.
    transferable: actor.workspace.permissions.includes(OWNER_CODE) && !self && member.status === "active",
  };
}

function MemberName({ member, actor }: { member: Member; actor: Actor }) {
  return (
    <div className="min-w-40 max-w-80 break-words">
      <DirText>{member.name}</DirText>
      {reachOf(member, actor).self ? (
        <>
          {" "}
          <Trans id="members.you">(you)</Trans>
        </>
      ) : null}
    </div>
  );
}

function MemberRole({ member, actor }: { member: Member; actor: Actor }) {
  const { i18n } = useLingui();
  const { below, isOwner } = reachOf(member, actor);
  return (
    <>
      {below && member.status === "active" ? (
        <RoleCell member={member} actor={actor} />
      ) : (
        roleLabel(i18n, member.role, member.role_name)
      )}
      {isOwner ? (
        <p className="text-sm text-text-muted">
          <Trans id="members.one_owner">A workspace needs one Owner.</Trans>
        </p>
      ) : null}
    </>
  );
}

function MemberActions({ member, actor }: { member: Member; actor: Actor }) {
  const { self, isOwner, below, transferable } = reachOf(member, actor);
  return (
    <div className="flex flex-wrap gap-2 [&_button]:whitespace-nowrap">
      {transferable ? <MakeOwnerCell member={member} actor={actor} /> : null}
      {below ? <RemoveCell member={member} actor={actor} /> : null}
      {self && !isOwner ? <LeaveWorkspace workspace={actor.workspace} /> : null}
    </div>
  );
}

function useApprovalColumn(actor: Actor): Column<Member> {
  const { t } = useLingui();
  return {
    id: "approval",
    header: t({ id: "members.col_approval", message: "Approval" }),
    cell: (member) =>
      member.switchable ? (
        <ApprovalSwitch
          workspaceId={actor.workspace.id}
          userId={member.user_id}
          name={member.name}
          needsApproval={member.needs_approval}
          refresh={actor.refresh}
          onFailure={whenForbidden(actor)}
        />
      ) : null,
  };
}

function MemberTable({ members, actor }: { members: Member[]; actor: Actor }) {
  const { t } = useLingui();
  const approvalColumn = useApprovalColumn(actor);
  // Only an Owner or Admin is offered the switch, and only on someone who is neither.
  const approval = members.some((member) => member.switchable);
  const columns: Column<Member>[] = [
    {
      id: "name",
      header: t({ id: "members.col_name", message: "Name" }),
      cell: (member) => <MemberName member={member} actor={actor} />,
    },
    {
      id: "role",
      header: t({ id: "members.col_role", message: "Role" }),
      className: "wrap-normal break-normal",
      cell: (member) => <MemberRole member={member} actor={actor} />,
    },
    {
      id: "status",
      header: t({ id: "members.col_status", message: "Status" }),
      cell: (member) =>
        member.status === "suspended" ? (
          <Trans id="members.status_suspended">Suspended</Trans>
        ) : (
          <Trans id="members.status_active">Active</Trans>
        ),
    },
    ...(approval ? [approvalColumn] : []),
    {
      id: "actions",
      header: t({ id: "members.col_actions", message: "Actions" }),
      cell: (member) => <MemberActions member={member} actor={actor} />,
    },
  ];
  const table = (
    <DataTable
      label={t({ id: "members.title", message: "Members" })}
      testId="members-scroll"
      rows={members}
      rowId={(member) => member.user_id}
      columns={columns}
    />
  );
  return approval ? <WithApprovalNote workspaceId={actor.workspace.id}>{table}</WithApprovalNote> : table;
}

function ManageMembers({
  workspace,
  focusHeading,
  stamp,
  bump,
}: {
  workspace: Workspace;
  focusHeading: () => void;
  stamp: number;
  bump: () => void;
}) {
  const session = useRouteLoaderData<Session>(SESSION_ROUTE_ID);
  const { state, reload, refresh } = useLoad(
    membersSchema,
    `/api/v1/workspaces/${workspace.id}/members?limit=100`,
    0,
    requestPages,
  );
  const refreshAll = () => {
    refresh();
    bump();
  };
  const read = useRoleRows(workspace.id, workspace.permissions);
  const actor = {
    workspace,
    roles: read.rows,
    rolesStatus: read.state.status,
    me: session?.user.id,
    refresh,
    refreshAll,
    focusHeading,
  };
  return (
    <>
      <p className="text-text-muted">
        <Trans id="members.org_admins">
          Organization owners and admins have access to every workspace without being listed here.
        </Trans>
      </p>
      {read.state.status === "failed" ? (
        <ErrorPanel
          focusOnMount
          error={read.state.error}
          onRetry={read.reload}
          {...shellCopy("link", read.state.error)}
        />
      ) : null}
      <Listed state={state} reload={reload} shape="table" reserve="min-h-56">
        {(members) => <MemberTable members={members} actor={actor} />}
      </Listed>
      <Invitations workspace={workspace} stamp={stamp} />
    </>
  );
}

function Members({ workspace }: { workspace: Workspace }) {
  const canManage = workspace.permissions.includes("settings.manage");
  const heading = useHeadingFocus();
  // The invitations list reads again when the stamp changes. The Invite button sits in the heading row, above both
  // lists, so it stays where it is while they load.
  const [stamp, setStamp] = useState(0);
  const bump = () => setStamp((now) => now + 1);
  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 ref={heading.ref} tabIndex={-1} className="font-heading text-2xl outline-none">
          <Trans id="members.title">Members</Trans>
        </h1>
        {canManage ? <InviteButton workspace={workspace} onSent={bump} /> : null}
      </div>
      {canManage ? (
        <ManageMembers workspace={workspace} focusHeading={heading.move} stamp={stamp} bump={bump} />
      ) : (
        <>
          <p>
            <Trans id="members.need_admin">You need the admin role to see the members.</Trans>
          </p>
          <div>
            <LeaveWorkspace workspace={workspace} />
          </div>
        </>
      )}
    </>
  );
}

export function MembersPage() {
  const { ws } = useParams();
  const data = useShellData();
  if ("error" in data)
    return (
      <h1 className="font-heading text-2xl">
        <Trans id="members.title">Members</Trans>
      </h1>
    );
  const workspace = data.workspaces.find((candidate) => candidate.id === ws);
  if (!workspace || workspace.organization_type === "personal") return <NotFoundPage />;
  return <Members workspace={workspace} />;
}
