import { Trans, useLingui } from "@lingui/react/macro";
import { useState } from "react";
import { useNavigate, useRevalidator } from "react-router";
import { z } from "zod";
import { readZone } from "../account/prefs";
import { useLoad } from "../account/use-load";
import { useAction } from "../auth/auth-frame";
import { type ApiError, request } from "../http/client";
import { formatDate } from "../i18n/i18n";
import { signInPath } from "../session/return-to";
import { ORG_ROLES, roleLabel } from "../settings/roles";
import { Button } from "../ui/button";
import { Card } from "../ui/card";
import { DirText } from "../ui/dir-text";
import { ErrorPanel } from "../ui/error-panel";
import { DATE_TIME, useFormatPrefs } from "../ui/localized";

const PATH = "/api/v1/invitations";

const invitation = z.object({
  kind: z.enum(["workspace", "organization"]),
  id: z.string(),
  name: z.string(),
  role: z.string(),
  role_name: z.string().nullish(),
  inviter: z.string(),
  expires_at: z.string(),
});
type Invitation = z.infer<typeof invitation>;
export const list = z.array(invitation);

const joined = z
  .object({ workspace_id: z.string().optional(), organization_id: z.string().optional() })
  .transform((answer) => {
    if (answer.organization_id) return `/o/${answer.organization_id}`;
    return answer.workspace_id ? `/w/${answer.workspace_id}` : "/";
  });

function useRole({ kind, role, role_name: own }: Invitation): string {
  const { i18n } = useLingui();
  if (kind === "workspace") return own ?? roleLabel(i18n, role, role);
  return Object.hasOwn(ORG_ROLES, role) ? i18n._(ORG_ROLES[role as keyof typeof ORG_ROLES]) : role;
}

// Used, withdrawn or expired, or no longer there at all.
const hasEnded = (error: ApiError) => error.status === 410 || error.status === 404;

function Refused({ error }: { error: ApiError }) {
  if (hasEnded(error)) {
    return (
      <p role="status">
        <Trans id="onboarding.invitations.ended">
          This invitation has ended. Ask the person who invited you for a new one.
        </Trans>
      </p>
    );
  }
  return (
    <ErrorPanel
      error={error}
      what={<Trans id="onboarding.invitations.accept_failed.what">We could not accept the invitation</Trans>}
    />
  );
}

function Row({ row }: { row: Invitation }) {
  const prefs = useFormatPrefs();
  const navigate = useNavigate();
  const revalidator = useRevalidator();
  const role = useRole(row);
  const [ended, setEnded] = useState(false);
  const accept = useAction(
    async () => {
      const landing = await request(joined, `${PATH}/${row.id}/accept`, {
        method: "POST",
        body: { kind: row.kind },
      });
      // The shell's list of workspaces does not hold the new one yet.
      await revalidator.revalidate();
      await navigate(landing);
    },
    (error) => {
      if (error.state === "session_expired") void navigate(signInPath("/"));
      if (hasEnded(error)) setEnded(true);
    },
  );
  const until = formatDate(new Date(row.expires_at), prefs, readZone(), DATE_TIME);
  const { inviter, name } = row;
  return (
    <Card as="li" className="flex flex-col items-start gap-2">
      <p>
        <Trans id="onboarding.invitations.from">
          <bdi>{inviter}</bdi> invited you to join <bdi>{name}</bdi> as <bdi>{role}</bdi>.
        </Trans>
      </p>
      {ended ? null : (
        <>
          <p className="text-text-muted">
            <Trans id="onboarding.invitations.until">
              Open until <DirText>{until}</DirText>.
            </Trans>
          </p>
          <Button
            rank="primary"
            data-testid="my-invitation-accept"
            onPress={() => void accept.run()}
            busy={accept.pending}
            aria-disabled={accept.pending}
          >
            <Trans id="onboarding.invitations.accept">Accept invitation</Trans>
          </Button>
        </>
      )}
      {accept.failure ? <Refused error={accept.failure} /> : null}
    </Card>
  );
}

/** The invitations made to the person's own address: they are accepted here, without the mailed link. */
export function MyInvitations() {
  const { state, reload } = useLoad(list, PATH);
  if (state.status === "loading") return null;
  if (state.status === "failed") {
    return (
      <ErrorPanel
        error={state.error}
        onRetry={reload}
        what={<Trans id="onboarding.invitations.load_failed.what">We could not load your invitations</Trans>}
        meaning={
          <Trans id="onboarding.invitations.load_failed.meaning">
            If someone invited you, try again before you set up anything new.
          </Trans>
        }
      />
    );
  }
  if (state.data.length === 0) return null;
  return (
    <section className="mb-6 flex max-w-md flex-col gap-3">
      <h2 className="font-heading text-xl">
        <Trans id="onboarding.invitations.title">Invitations to you</Trans>
      </h2>
      <ul className="flex flex-col gap-3">
        {state.data.map((row) => (
          <Row key={`${row.kind}:${row.id}`} row={row} />
        ))}
      </ul>
    </section>
  );
}
