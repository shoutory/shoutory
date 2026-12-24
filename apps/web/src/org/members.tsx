import { Trans, useLingui } from "@lingui/react/macro";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { Form } from "react-aria-components";
import { Link, useParams, useRouteLoaderData } from "react-router";
import { z } from "zod";
import { readZone } from "../account/prefs";
import { useLoad } from "../account/use-load";
import { SubmitButton } from "../auth/auth-frame";
import { useStepUp } from "../auth/step-up";
import { type ApiError, request, requestPages } from "../http/client";
import { NotFoundPage } from "../pages/system-pages";
import { SESSION_ROUTE_ID, type Session } from "../session/session";
import { endedCopy, InvitationActions, thenReadAgain } from "../settings/invitation-actions";
import { InviteDialog, type InviteDoors, useInvite } from "../settings/invite-dialog";
import { ConfirmChange, changeCopy, Listed, useHeadingFocus } from "../settings/member-actions";
import { NewLink } from "../settings/new-link";
import { ORG_ROLES } from "../settings/roles";
import { InviteSubmitWords, SendMailChoice, useSendMail } from "../settings/send-mail";
import { type Organization, useShellData } from "../shell/shell-data";
import { Button } from "../ui/button";
import { DirText } from "../ui/dir-text";
import { EmptyState } from "../ui/empty-state";
import { ErrorPanel } from "../ui/error-panel";
import { LocalizedDateTime } from "../ui/localized";
import { Select } from "../ui/select";
import { TextField } from "../ui/text-field";

const MAX_EMAIL = 254;
const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

const INVITABLE = ["admin", "member", "billing"] as const;

const membersSchema = z.array(z.object({ user_id: z.string(), name: z.string(), org_role: z.string() }));
const invitationsSchema = z.array(
  z.object({
    id: z.string(),
    email: z.string(),
    org_role: z.string(),
    expires_at: z.iso.datetime({ offset: true }),
  }),
);
type Member = z.infer<typeof membersSchema>[number];
type Invitation = z.infer<typeof invitationsSchema>[number];
const nothing = z.null();
const sent = z.object({
  id: z.string(),
  email: z.string(),
  org_role: z.string(),
  link: z.string().optional(),
});
const linkMade = z.object({ link: z.string() });

function useRoleWord() {
  const { i18n } = useLingui();
  return (role: string) =>
    Object.hasOwn(ORG_ROLES, role) ? i18n._(ORG_ROLES[role as keyof typeof ORG_ROLES]) : role;
}

// The server decides every removal; the page only stops offering what it would refuse: an Owner or an Admin is
// removed by an Owner, never the person themself.
function mayRemove(caller: string, target: Member, me: string | undefined): boolean {
  if (target.user_id === me) return false;
  if (target.org_role === "owner" || target.org_role === "admin") return caller === "owner";
  return true;
}

function removeCopy(error: ApiError) {
  if (error.details?.reason !== "workspace_owner") return undefined;
  return {
    what: <Trans id="org.members.workspace_owner.what">That person is the Owner of a workspace</Trans>,
    meaning: (
      <Trans id="org.members.workspace_owner.meaning">
        Hand that workspace to someone else first. Nothing was changed.
      </Trans>
    ),
  };
}

function RemoveMember({ org, member, onDone }: { org: Organization; member: Member; onDone: () => void }) {
  const stepUp = useStepUp();
  const [open, setOpen] = useState(false);
  const [declined, setDeclined] = useState<ApiError | null>(null);
  const { name } = member;
  const run = async () => {
    const path = `/api/v1/organizations/${org.id}/members/${member.user_id}`;
    await stepUp(() => request(nothing, path, { method: "DELETE" }));
  };
  return (
    <>
      <Button
        onPress={() => {
          setDeclined(null);
          setOpen(true);
        }}
      >
        <Trans id="org.members.remove">Remove</Trans>
        <span className="sr-only">
          {" "}
          <DirText>{name}</DirText>
        </span>
      </Button>
      {declined ? <ErrorPanel focusOnMount error={declined} {...changeCopy(declined)} /> : null}
      <ConfirmChange
        title={
          <Trans id="org.members.remove_title">
            Remove <DirText>{name}</DirText>?
          </Trans>
        }
        label={<Trans id="org.members.remove">Remove</Trans>}
        isOpen={open}
        onClose={() => setOpen(false)}
        run={run}
        onDone={onDone}
        onDeclined={setDeclined}
        copyFor={removeCopy}
      >
        <Trans id="org.members.remove_body">
          They lose access to every workspace of this organization now and are signed out everywhere. You can
          invite them again.
        </Trans>
      </ConfirmChange>
    </>
  );
}

function MemberRow({
  org,
  member,
  me,
  owners,
  onRemoved,
}: {
  org: Organization;
  member: Member;
  me: string | undefined;
  owners: number;
  onRemoved: () => void;
}) {
  const word = useRoleWord();
  const soleOwner = member.org_role === "owner" && owners === 1;
  return (
    <tr>
      <td className="py-2 pe-5 wrap-anywhere">
        <DirText>{member.name}</DirText>
        {member.user_id === me ? (
          <>
            {" "}
            <Trans id="members.you">(you)</Trans>
          </>
        ) : null}
      </td>
      <td className="py-2 pe-5">
        {word(member.org_role)}
        {soleOwner ? (
          <p className="text-sm text-text-muted">
            <Trans id="org.members.one_owner">An organization needs one Owner.</Trans>
          </p>
        ) : null}
      </td>
      <td className="py-2">
        {!soleOwner && mayRemove(org.org_role, member, me) ? (
          <RemoveMember org={org} member={member} onDone={onRemoved} />
        ) : null}
      </td>
    </tr>
  );
}

function MemberTable({
  org,
  members,
  me,
  onRemoved,
}: {
  org: Organization;
  members: Member[];
  me: string | undefined;
  onRemoved: () => void;
}) {
  const { t } = useLingui();
  const owners = members.filter((member) => member.org_role === "owner").length;
  return (
    <div className="relative overflow-x-auto" data-testid="org-members-scroll">
      <table
        aria-label={t({ id: "org.members.table", message: "Organization members" })}
        className="w-full text-start"
      >
        <thead>
          <tr>
            <th className="pe-5 text-start">
              <Trans id="members.col_name">Name</Trans>
            </th>
            <th className="pe-5 text-start">
              <Trans id="members.col_role">Role</Trans>
            </th>
            <th className="sr-only">
              <Trans id="members.col_actions">Actions</Trans>
            </th>
          </tr>
        </thead>
        <tbody>
          {members.map((member) => (
            <MemberRow
              key={member.user_id}
              org={org}
              member={member}
              me={me}
              owners={owners}
              onRemoved={onRemoved}
            />
          ))}
        </tbody>
      </table>
    </div>
  );
}

function inviteCopy(error: ApiError) {
  if (error.details?.reason !== "pending_duplicate") return changeCopy(error);
  return {
    what: <Trans id="invite.duplicate.what">That person is already invited</Trans>,
    meaning: (
      <Trans id="invite.duplicate.meaning">
        An invitation to that address is still pending. Revoke it to send a new one. Nothing was changed.
      </Trans>
    ),
  };
}

function InviteForm({ org, onSent, onShown, onPending }: { org: Organization } & InviteDoors) {
  const { t, i18n } = useLingui();
  const stepUp = useStepUp();
  const form = useRef<HTMLFormElement>(null);
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<string>("member");
  const [invalid, setInvalid] = useState(false);
  const mail = useSendMail();
  const invite = useInvite(async () => {
    const body = { email: email.trim(), org_role: role, send_mail: mail.send };
    const made = await stepUp(() =>
      request(sent, `/api/v1/organizations/${org.id}/invitations`, { method: "POST", body }),
    );
    if (made.link === undefined) onSent();
    else onShown({ email: made.email, name: org.name, link: made.link, confirms: mail.confirms });
  }, mail.refuse);
  const { pending } = invite;
  useEffect(() => onPending(pending), [pending, onPending]);
  const roles = INVITABLE.map((key) => ({ value: key, label: i18n._(ORG_ROLES[key]) }));
  return (
    <Form
      ref={form}
      validationBehavior="aria"
      onSubmit={(event) => {
        event.preventDefault();
        const bad = !EMAIL.test(email.trim());
        setInvalid(bad);
        if (bad) form.current?.querySelector<HTMLInputElement>('input[name="email"]')?.focus();
        else void invite.run();
      }}
      className="flex flex-col gap-5"
    >
      <TextField
        label={t({ id: "invite.email", message: "Email" })}
        name="email"
        type="email"
        maxLength={MAX_EMAIL}
        value={email}
        onChange={(value) => {
          setEmail(value);
          setInvalid(false);
        }}
        {...(invalid
          ? { errorMessage: t({ id: "invite.email_bad", message: "Enter a valid email address." }) }
          : {})}
      />
      <Select
        label={t({ id: "invite.role", message: "Role" })}
        value={role}
        onChange={setRole}
        options={roles}
      />
      <SendMailChoice mail={mail} />
      {invite.failure ? (
        <ErrorPanel focusOnMount error={invite.failure} {...inviteCopy(invite.failure)} />
      ) : null}
      <SubmitButton pending={invite.pending} online={invite.online}>
        <InviteSubmitWords send={mail.send} />
      </SubmitButton>
    </Form>
  );
}

function InviteButton({ org, onSent }: { org: Organization; onSent: () => void }) {
  return (
    <InviteDialog
      openTestId="org-invite-open"
      title={<Trans id="org.members.invite_title">Invite someone to the organization</Trans>}
      onSent={onSent}
      form={(doors) => <InviteForm org={org} {...doors} />}
    />
  );
}

interface InvitationActs {
  onRevoke: (invitation: Invitation) => void;
  onNewLink: (invitation: Invitation) => void;
}

function InvitationRow({ invitation, onRevoke, onNewLink }: { invitation: Invitation } & InvitationActs) {
  const word = useRoleWord();
  const at = new Date(invitation.expires_at);
  return (
    <tr>
      <td className="py-2 pe-5 wrap-anywhere">
        <DirText dir="ltr">{invitation.email}</DirText>
      </td>
      <td className="py-2 pe-5">{word(invitation.org_role)}</td>
      <td className="py-2 pe-5">
        {at.getTime() < Date.now() ? (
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
  return (
    <div className="relative overflow-x-auto" data-testid="org-invitations-scroll">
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
              onRevoke={onRevoke}
              onNewLink={onNewLink}
            />
          ))}
        </tbody>
      </table>
    </div>
  );
}

function Invitations({
  org,
  stamp,
  focusHeading,
}: {
  org: Organization;
  stamp: number;
  focusHeading: () => void;
}) {
  const { state, reload, refresh } = useLoad(
    invitationsSchema,
    `/api/v1/organizations/${org.id}/invitations?limit=100`,
    stamp,
    requestPages,
  );
  const [revoking, setRevoking] = useState<Invitation | null>(null);
  const [linking, setLinking] = useState<Invitation | null>(null);
  const stepUp = useStepUp();
  const email = revoking?.email ?? "";
  const run = async () => {
    const path = `/api/v1/organizations/${org.id}/invitations/${revoking?.id}`;
    await thenReadAgain(refresh, () => request(nothing, path, { method: "DELETE" }));
  };
  const newLink = async () => {
    const path = `/api/v1/organizations/${org.id}/invitations/${linking?.id}/link`;
    const made = await thenReadAgain(refresh, () =>
      stepUp(() => request(linkMade, path, { method: "POST" })),
    );
    return made.link;
  };
  return (
    <section className="flex flex-col gap-3">
      <h2 className="font-heading text-xl">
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
        name={org.name}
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
        onDone={focusHeading}
        copyFor={endedCopy}
      >
        <Trans id="invitations.revoke_body">
          The link they were sent stops working. You can invite them again.
        </Trans>
      </ConfirmChange>
    </section>
  );
}

function ManageMembers({
  org,
  stamp,
  focusHeading,
}: {
  org: Organization;
  stamp: number;
  focusHeading: () => void;
}) {
  const session = useRouteLoaderData<Session>(SESSION_ROUTE_ID);
  const { state, reload, refresh } = useLoad(
    membersSchema,
    `/api/v1/organizations/${org.id}/members?limit=100`,
    stamp,
    requestPages,
  );
  return (
    <>
      <Listed state={state} reload={reload} shape="table" reserve="min-h-32">
        {(members) => (
          <MemberTable
            org={org}
            members={members}
            me={session?.user.id}
            onRemoved={() => {
              refresh();
              focusHeading();
            }}
          />
        )}
      </Listed>
      <Invitations org={org} stamp={stamp} focusHeading={focusHeading} />
    </>
  );
}

function Members({ org }: { org: Organization }) {
  const heading = useHeadingFocus();
  const [stamp, setStamp] = useState(0);
  const canManage = org.org_role === "owner" || org.org_role === "admin";
  let body: ReactNode = (
    <p>
      <Trans id="org.members.need_admin">
        Only an owner or admin of this organization can see its members.
      </Trans>
    </p>
  );
  if (canManage) body = <ManageMembers org={org} stamp={stamp} focusHeading={heading.move} />;
  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 ref={heading.ref} tabIndex={-1} className="font-heading text-2xl outline-none">
          <Trans id="org.members.title">Organization members</Trans>
        </h1>
        {canManage ? (
          <div className="flex flex-col items-start gap-3 sm:flex-row sm:flex-wrap sm:items-center sm:gap-4">
            <Link to={`/o/${org.id}/sso`} className="min-h-6 pointer-coarse:min-h-11 text-link underline">
              <Trans id="org.sso.title">Company sign-in</Trans>
            </Link>
            {org.type === "personal" ? null : (
              <Link
                to={`/o/${org.id}/branding`}
                data-testid="org-branding-link"
                className="min-h-6 pointer-coarse:min-h-11 text-link underline"
              >
                <Trans id="org.branding.title">Branding</Trans>
              </Link>
            )}
            <InviteButton org={org} onSent={() => setStamp((now) => now + 1)} />
          </div>
        ) : null}
      </div>
      {body}
    </>
  );
}

export function OrganizationMembersPage() {
  const { org: id } = useParams();
  const data = useShellData();
  if ("error" in data)
    return (
      <h1 className="font-heading text-2xl">
        <Trans id="org.members.title">Organization members</Trans>
      </h1>
    );
  const org = data.organizations.find((candidate) => candidate.id === id);
  if (!org || org.type === "personal") return <NotFoundPage />;
  return <Members org={org} />;
}
