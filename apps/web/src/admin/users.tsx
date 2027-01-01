import { Trans, useLingui } from "@lingui/react/macro";
import { useState } from "react";
import { useRouteLoaderData } from "react-router";
import { z } from "zod";
import { useLoad } from "../account/use-load";
import { useInstanceMode } from "../auth/instance-mode";
import { useStepUp } from "../auth/step-up";
import { keyedPost, requestPages } from "../http/client";
import { SESSION_ROUTE_ID, type Session } from "../session/session";
import { Button } from "../ui/button";
import { ConfirmChange, changeCopy, Listed, useChange } from "../ui/change-actions";
import { type Column, DataTable } from "../ui/data-table";
import { DirText } from "../ui/dir-text";
import { EmptyState } from "../ui/empty-state";
import { ErrorPanel } from "../ui/error-panel";
import { LocalizedDateTime } from "../ui/localized";
import { PageHead } from "../ui/page-head";
import { PasswordLink } from "./password-link";

export const usersSchema = z.array(
  z.object({
    id: z.string(),
    name: z.string(),
    email: z.string(),
    created_at: z.string(),
    last_sign_in_at: z.string().nullable(),
    suspended_at: z.string().nullable(),
  }),
);
type User = z.infer<typeof usersSchema>[number];
const answer = z.object({ id: z.string(), suspended: z.boolean() });

function useSuspension(user: User, refresh: () => void) {
  const stepUp = useStepUp();
  const [post] = useState(keyedPost);
  return async (suspended: boolean) => {
    await stepUp(() => post(answer, `/api/v1/admin/users/${user.id}/suspension`, { suspended }));
    refresh();
  };
}

function Lift({ user, refresh }: { user: User; refresh: () => void }) {
  const set = useSuspension(user, refresh);
  const lift = useChange(() => set(false));
  return (
    <div className="flex flex-col items-start gap-2">
      <Button
        data-testid={`lift-${user.id}`}
        busy={lift.pending}
        aria-disabled={lift.pending || !lift.online}
        onPress={() => void lift.run()}
      >
        <Trans id="admin.users.lift">Lift suspension</Trans>
        <span className="sr-only">
          {" "}
          <DirText>{user.name}</DirText>
        </span>
      </Button>
      {lift.failure ? <ErrorPanel focusOnMount error={lift.failure} {...changeCopy(lift.failure)} /> : null}
    </div>
  );
}

function Suspend({ user, refresh }: { user: User; refresh: () => void }) {
  const [open, setOpen] = useState(false);
  const set = useSuspension(user, refresh);
  return (
    <>
      <Button rank="danger" data-testid={`suspend-${user.id}`} onPress={() => setOpen(true)}>
        <Trans id="admin.users.suspend">Suspend</Trans>
        <span className="sr-only">
          {" "}
          <DirText>{user.name}</DirText>
        </span>
      </Button>
      <ConfirmChange
        danger
        title={
          <Trans id="admin.users.suspend_title">
            Suspend <DirText>{user.name}</DirText>?
          </Trans>
        }
        label={<Trans id="admin.users.suspend">Suspend</Trans>}
        isOpen={open}
        onClose={() => setOpen(false)}
        run={() => set(true)}
      >
        <Trans id="admin.users.suspend_effect">
          They are signed out everywhere and cannot sign in again until you lift the suspension. Their data
          stays.
        </Trans>
      </ConfirmChange>
    </>
  );
}

function UserActions({ user, refresh }: { user: User; refresh: () => void }) {
  const mode = useInstanceMode();
  const me = (useRouteLoaderData(SESSION_ROUTE_ID) as Session).user.id;
  if (user.suspended_at) return <Lift user={user} refresh={refresh} />;
  return (
    <div className="flex flex-wrap items-start gap-2 [&_button]:whitespace-nowrap">
      {user.id === me ? null : <Suspend user={user} refresh={refresh} />}
      {mode.known && !mode.mail && user.id !== me ? <PasswordLink user={user} /> : null}
    </div>
  );
}

function useUserColumns(refresh: () => void): Column<User>[] {
  const { t } = useLingui();
  return [
    {
      id: "user",
      header: t({ id: "admin.users.col_user", message: "User" }),
      rowHeader: true,
      cell: (user) => (
        <div className="min-w-40 max-w-80 break-words">
          <DirText>{user.name}</DirText>
          <p className="text-sm text-text-muted">
            <DirText dir="ltr">{user.email}</DirText>
          </p>
        </div>
      ),
    },
    {
      id: "status",
      header: t({ id: "admin.users.col_status", message: "Status" }),
      cell: (user) =>
        user.suspended_at ? (
          <strong>
            <Trans id="admin.users.suspended">Suspended</Trans>
          </strong>
        ) : (
          <Trans id="admin.users.active">Active</Trans>
        ),
    },
    {
      id: "last_sign_in",
      header: t({ id: "admin.users.col_last_sign_in", message: "Last sign-in" }),
      className: "whitespace-nowrap",
      cell: (user) => (
        <span data-testid="last-sign-in">
          {user.last_sign_in_at ? (
            <LocalizedDateTime value={new Date(user.last_sign_in_at)} />
          ) : (
            <Trans id="admin.users.never">Never</Trans>
          )}
        </span>
      ),
    },
    {
      id: "action",
      header: t({ id: "admin.users.col_action", message: "Action" }),
      cell: (user) => <UserActions user={user} refresh={refresh} />,
    },
  ];
}

function UserTable({ users, refresh }: { users: User[]; refresh: () => void }) {
  const { t } = useLingui();
  const columns = useUserColumns(refresh);
  if (users.length === 0)
    return <EmptyState kind="cleared" title={<Trans id="admin.users.none">No users</Trans>} />;
  return (
    <DataTable
      label={t({ id: "admin.users.title", message: "Users" })}
      testId="users-scroll"
      rows={users}
      rowId={(user) => user.id}
      rowProps={(user) => ({
        "data-testid": `user-${user.id}`,
        "data-state": user.suspended_at ? "suspended" : "active",
      })}
      columns={columns}
    />
  );
}

export function UsersPage() {
  const load = useLoad(usersSchema, "/api/v1/admin/users?limit=100", 0, requestPages);
  return (
    <>
      <PageHead title={<Trans id="admin.users.title">Users</Trans>} />
      <Listed state={load.state} reload={load.reload} shape="table">
        {(users) => <UserTable users={users} refresh={load.refresh} />}
      </Listed>
    </>
  );
}
