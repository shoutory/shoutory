import { msg } from "@lingui/core/macro";
import { Trans, useLingui } from "@lingui/react/macro";
import { useEffect, useRef, useState } from "react";
import { Form } from "react-aria-components";
import { z } from "zod";
import { authCopy } from "../auth/auth-copy";
import { SubmitButton } from "../auth/auth-frame";
import { type ApiError, request } from "../http/client";
import type { Workspace } from "../shell/shell-data";
import { ErrorPanel } from "../ui/error-panel";
import { Select } from "../ui/select";
import { TextField } from "../ui/text-field";
import { InviteDialog, type InviteDoors, useInvite } from "./invite-dialog";
import { changeCopy } from "./member-actions";
import { roleOptions, useRoleRows } from "./roles";
import { InviteSubmitWords, SendMailChoice, useSendMail } from "./send-mail";

const MAX_EMAIL = 254;
const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
const sent = z.object({
  id: z.string(),
  email: z.string(),
  role_key: z.string(),
  link: z.string().optional(),
});

const EXPIRIES = [
  { seconds: 3600, label: msg({ id: "invite.exp_1h", message: "1 hour" }) },
  { seconds: 86_400, label: msg({ id: "invite.exp_24h", message: "24 hours" }) },
  { seconds: 172_800, label: msg({ id: "invite.exp_48h", message: "48 hours" }) },
  { seconds: 604_800, label: msg({ id: "invite.exp_7d", message: "7 days" }) },
  { seconds: 1_209_600, label: msg({ id: "invite.exp_14d", message: "14 days" }) },
];
const DEFAULT_EXPIRY = "172800";

function inviteCopy(error: ApiError) {
  if (error.details?.reason === "pending_duplicate")
    return {
      what: <Trans id="invite.duplicate.what">That person is already invited</Trans>,
      meaning: (
        <Trans id="invite.duplicate.meaning">
          An invitation to that address is still pending. Revoke it to send a new one. Nothing was changed.
        </Trans>
      ),
    };
  if (error.code === "limit_reached")
    return {
      what: <Trans id="invite.limit.what">We could not send the invitation</Trans>,
      meaning: (
        <Trans id="invite.limit.meaning">
          This workspace already has 100 pending invitations, the most it can hold. Revoke some first. Nothing
          was changed.
        </Trans>
      ),
    };
  return changeCopy(error);
}

type Say = ReturnType<typeof useLingui>["t"];

// Why an invitation cannot be sent yet: the roles are on their way, could not be read, or none can be chosen.
function waitingFor(status: "loading" | "done" | "failed", role: string, t: Say): string | undefined {
  if (status === "loading") return t({ id: "invite.roles_loading", message: "Loading roles…" });
  if (status === "failed") return t({ id: "invite.roles_failed", message: "The roles could not be loaded." });
  return role === "" ? t({ id: "invite.role_none", message: "No role can be given." }) : undefined;
}

function useRolePick(workspace: Workspace) {
  const { t, i18n } = useLingui();
  const [picked, setPicked] = useState("");
  const read = useRoleRows(workspace.id, workspace.permissions);
  const roles = roleOptions(i18n, read.rows);
  // Viewer is the first choice once the roles are in, and only if the person may give it; until then nothing is chosen.
  const role = picked !== "" ? picked : (roles.find((option) => option.value === "viewer")?.value ?? "");
  return { read, roles, role, setPicked, wait: waitingFor(read.state.status, role, t) };
}

function RoleField({ pick }: { pick: ReturnType<typeof useRolePick> }) {
  const { t } = useLingui();
  const { read, roles, role, setPicked, wait } = pick;
  return (
    <>
      {read.state.status === "failed" ? (
        <ErrorPanel
          focusOnMount
          error={read.state.error}
          onRetry={read.reload}
          {...authCopy("link", read.state.error)}
        />
      ) : null}
      <Select
        label={t({ id: "invite.role", message: "Role" })}
        testId="invite-role"
        value={role}
        onChange={setPicked}
        options={roles}
        unavailable={read.state.status !== "done"}
        reason={wait ?? ""}
      />
    </>
  );
}

function EmailField(props: { value: string; invalid: boolean; onChange: (value: string) => void }) {
  const { t } = useLingui();
  return (
    <TextField
      label={t({ id: "invite.email", message: "Email" })}
      name="email"
      testId="invite-email"
      type="email"
      maxLength={MAX_EMAIL}
      value={props.value}
      onChange={props.onChange}
      {...(props.invalid
        ? { errorMessage: t({ id: "invite.email_bad", message: "Enter a valid email address." }) }
        : {})}
    />
  );
}

function InviteForm({ workspace, onSent, onShown, onPending }: { workspace: Workspace } & InviteDoors) {
  const { t, i18n } = useLingui();
  const form = useRef<HTMLFormElement>(null);
  const [email, setEmail] = useState("");
  const [expiry, setExpiry] = useState(DEFAULT_EXPIRY);
  const [invalid, setInvalid] = useState(false);
  const pick = useRolePick(workspace);
  const { role, wait } = pick;
  const mail = useSendMail();
  const invite = useInvite(async () => {
    const body = { email: email.trim(), role_key: role, expires_in: Number(expiry), send_mail: mail.send };
    const made = await request(sent, `/api/v1/workspaces/${workspace.id}/invitations`, {
      method: "POST",
      body,
    });
    if (made.link === undefined) onSent();
    else onShown({ email: made.email, name: workspace.name, link: made.link, confirms: mail.confirms });
  }, mail.refuse);
  const { pending } = invite;
  useEffect(() => onPending(pending), [pending, onPending]);
  const expiries = EXPIRIES.map((option) => ({ value: String(option.seconds), label: i18n._(option.label) }));
  return (
    <Form
      ref={form}
      validationBehavior="aria"
      onSubmit={(event) => {
        event.preventDefault();
        if (wait !== undefined) return;
        const bad = !EMAIL.test(email.trim());
        setInvalid(bad);
        if (bad) form.current?.querySelector<HTMLInputElement>('input[name="email"]')?.focus();
        else void invite.run();
      }}
      className="flex flex-col gap-5"
    >
      <EmailField
        value={email}
        invalid={invalid}
        onChange={(value) => {
          setEmail(value);
          setInvalid(false);
        }}
      />
      <RoleField pick={pick} />
      <Select
        label={t({ id: "invite.expiry", message: "Expires after" })}
        value={expiry}
        onChange={setExpiry}
        options={expiries}
      />
      <SendMailChoice mail={mail} />
      {invite.failure ? (
        <ErrorPanel focusOnMount error={invite.failure} {...inviteCopy(invite.failure)} />
      ) : null}
      <SubmitButton
        testId="invite-submit"
        pending={invite.pending}
        online={invite.online}
        {...(wait === undefined ? {} : { unavailable: wait })}
      >
        <InviteSubmitWords send={mail.send} />
      </SubmitButton>
    </Form>
  );
}

export function InviteButton({ workspace, onSent }: { workspace: Workspace; onSent: () => void }) {
  return (
    <InviteDialog
      openTestId="invite-open"
      title={<Trans id="invite.title">Invite someone</Trans>}
      onSent={onSent}
      form={(doors) => <InviteForm workspace={workspace} {...doors} />}
    />
  );
}
