import { Trans, useLingui } from "@lingui/react/macro";
import { useState } from "react";
import { z } from "zod";
import { readZone } from "../account/prefs";
import { useLoad } from "../account/use-load";
import { request, requestPages } from "../http/client";
import type { Workspace } from "../shell/shell-data";
import { ConfirmChange, Listed, useHeadingFocus } from "../ui/change-actions";
import { DirText } from "../ui/dir-text";
import { EmptyState } from "../ui/empty-state";
import { DATE_CELL, LocalizedDateTime } from "../ui/localized";
import { endedCopy, InvitationActions, thenReadAgain } from "./invitation-actions";
import { NewLink } from "./new-link";
import { roleLabel } from "./roles";

const invitationsSchema = z.array(
  z.object({
    id: z.string(),
    email: z.string(),
    role_key: z.string(),
    role_name: z.string(),
    expires_at: z.iso.datetime({ offset: true }),
  }),
);
type Invitation = z.infer<typeof invitationsSchema>[number];

const nothing = z.null();
const linkMade = z.object({ link: z.string() });

interface InvitationActs {
  onRevoke: (invitation: Invitation) => void;
  onNewLink: (invitation: Invitation) => void;
}

type RowProps = { invitation: Invitation; now: number } & InvitationActs;

function InvitationRow({ invitation, now, onRevoke, onNewLink }: RowProps) {
  const { i18n } = useLingui();
  const at = new Date(invitation.expires_at);
  return (
    <tr>
      <td className="py-2 pe-5">
        <div className="min-w-40 max-w-80 break-words">
          <DirText dir="ltr">{invitation.email}</DirText>
        </div>
      </td>
      <td className="py-2 pe-5">{roleLabel(i18n, invitation.role_key, invitation.role_name)}</td>
      <td className={`py-2 pe-5 ${DATE_CELL}`}>
        {at.getTime() < now ? (
          <Trans id="invitations.expired">Expired</Trans>
        ) : (
          <LocalizedDateTime value={at} timeZone={readZone()} />
        )}
      </td>
      <td className="py-2">
        <InvitationActions
          email={invitation.email}
          onNewLink={() => onNewLink(invitation)}
          onRevoke={() => onRevoke(invitation)}
        />
      </td>
    </tr>
  );
}

function InvitationTable({
  invitations,
  onRevoke,
  onNewLink,
}: { invitations: Invitation[] } & InvitationActs) {
  const { t } = useLingui();
  const now = Date.now();
  return (
    <div className="relative overflow-x-auto" data-testid="invitations-scroll">
      <table
        aria-label={t({ id: "invitations.title", message: "Pending invitations" })}
        className="w-full text-start"
      >
        <thead>
          <tr>
            <th className="pe-5 text-start">
              <Trans id="invitations.col_email">Email</Trans>
            </th>
            <th className="pe-5 text-start">
              <Trans id="members.col_role">Role</Trans>
            </th>
            <th className="pe-5 text-start">
              <Trans id="invitations.col_expires">Expires</Trans>
            </th>
            <th className="sr-only">
              <Trans id="members.col_actions">Actions</Trans>
            </th>
          </tr>
        </thead>
        <tbody>
          {invitations.map((invitation) => (
            <InvitationRow
              key={invitation.id}
              invitation={invitation}
              now={now}
              onRevoke={onRevoke}
              onNewLink={onNewLink}
            />
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function Invitations({ workspace, stamp }: { workspace: Workspace; stamp: number }) {
  const { state, reload, refresh } = useLoad(
    invitationsSchema,
    `/api/v1/workspaces/${workspace.id}/invitations?limit=100`,
    stamp,
    requestPages,
  );
  // Held here, not in a row, so reloading the list never closes the question.
  const [revoking, setRevoking] = useState<Invitation | null>(null);
  const [linking, setLinking] = useState<Invitation | null>(null);
  const heading = useHeadingFocus();
  const email = revoking?.email ?? "";
  const path = `/api/v1/workspaces/${workspace.id}/invitations`;
  const run = async () => {
    await thenReadAgain(refresh, () => request(nothing, `${path}/${revoking?.id}`, { method: "DELETE" }));
  };
  const newLink = async () => {
    const made = await thenReadAgain(refresh, () =>
      request(linkMade, `${path}/${linking?.id}/link`, { method: "POST" }),
    );
    return made.link;
  };
  return (
    <section className="flex flex-col gap-3">
      <h2 ref={heading.ref} tabIndex={-1} className="font-heading text-xl outline-none">
        <Trans id="invitations.title">Pending invitations</Trans>
      </h2>
      <Listed state={state} reload={reload} shape="table" reserve="min-h-24">
        {(invitations) =>
          invitations.length === 0 ? (
            <EmptyState
              kind="first-use"
              title={<Trans id="invitations.empty_title">No pending invitations</Trans>}
            >
              <Trans id="invitations.empty_body">
                Invite a person by email and they appear here until they join.
              </Trans>
            </EmptyState>
          ) : (
            <InvitationTable invitations={invitations} onRevoke={setRevoking} onNewLink={setLinking} />
          )
        }
      </Listed>
      <NewLink
        email={linking?.email ?? null}
        name={workspace.name}
        run={newLink}
        onClose={() => setLinking(null)}
        copyFor={endedCopy}
      />
      <ConfirmChange
        title={
          <Trans id="invitations.revoke_title">
            Revoke the invitation to <DirText dir="ltr">{email}</DirText>?
          </Trans>
        }
        label={<Trans id="invitations.revoke">Revoke</Trans>}
        isOpen={revoking !== null}
        onClose={() => setRevoking(null)}
        run={run}
        onDone={heading.move}
        copyFor={endedCopy}
      >
        <Trans id="invitations.revoke_body">
          The link they were sent stops working. You can invite them again.
        </Trans>
      </ConfirmChange>
    </section>
  );
}
