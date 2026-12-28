import { Trans } from "@lingui/react/macro";
import { type ReactNode, useEffect, useState } from "react";
import { Form } from "react-aria-components";
import { Link, useLoaderData, useNavigate } from "react-router";
import { z } from "zod";
import { forgetKeptWords } from "../features/composer/kept-words";
import { ApiError, outcomeUnknown, request } from "../http/client";
import { signInPath } from "../session/return-to";
import type { Session } from "../session/session";
import { forgetWorkspace } from "../shell/last-workspace";
import { Button } from "../ui/button";
import { ErrorPanel } from "../ui/error-panel";
import { LoadingStatus } from "../ui/loading-status";
import { authCopy, shellCopy } from "./auth-copy";
import { AuthFrame, SubmitButton, useAction } from "./auth-frame";
import { useInstanceMode } from "./instance-mode";
import { InvitedTo, useInvitationLink } from "./invitation-link";
import { forgetInvitations, useInvitationToken } from "./invitation-token";
import { JoinForm } from "./join-form";

// A workspace invitation and an organization invitation share the page; they differ in where they are accepted and
// where the person lands.
const KINDS = {
  workspace: {
    prefix: "/invite",
    accept: "/api/v1/invitations/accept",
    joined: z.object({ workspace_id: z.uuid() }).transform((answer) => `/w/${answer.workspace_id}`),
  },
  organization: {
    prefix: "/org-invite",
    accept: "/api/v1/organization-invitations/accept",
    joined: z.object({ organization_id: z.uuid() }).transform((answer) => `/o/${answer.organization_id}`),
  },
} as const;
type Kind = keyof typeof KINDS;
const signedOutAnswer = z.object({ success: z.boolean() });

type Outcome = "expired" | "used" | "revoked" | "unknown" | "member" | "unverified" | "mismatch";

const BY_REASON: Record<string, Record<string, Outcome>> = {
  invitation_unusable: { expired: "expired", used: "used", revoked: "revoked" },
  conflict: { already_member: "member" },
  forbidden: { email_unverified: "unverified", email_mismatch: "mismatch" },
};

function outcomeOf(error: ApiError): Outcome | null {
  if (error.code === "not_found") return "unknown";
  const found = BY_REASON[error.code]?.[error.details?.reason ?? ""];
  return found ?? (error.code === "invitation_unusable" ? "unknown" : null);
}

const COPY: Record<Outcome, { what: ReactNode; meaning: ReactNode }> = {
  expired: {
    what: <Trans id="auth.invite.expired.what">This invitation has expired</Trans>,
    meaning: <Trans id="auth.invite.expired.meaning">An invitation stops working after a while.</Trans>,
  },
  used: {
    what: <Trans id="auth.invite.used.what">This invitation was already used</Trans>,
    meaning: <Trans id="auth.invite.used.meaning">Each invitation works once.</Trans>,
  },
  revoked: {
    what: <Trans id="auth.invite.revoked.what">This invitation was withdrawn</Trans>,
    meaning: <Trans id="auth.invite.revoked.meaning">The person who sent it cancelled it.</Trans>,
  },
  unknown: {
    what: <Trans id="auth.invite.unknown.what">We cannot find this invitation</Trans>,
    meaning: (
      <Trans id="auth.invite.unknown.meaning">
        The link may be incomplete. Check that you copied all of it.
      </Trans>
    ),
  },
  member: {
    what: <Trans id="auth.invite.member.what">You are already a member</Trans>,
    meaning: <Trans id="auth.invite.member.meaning">You can already open this workspace.</Trans>,
  },
  unverified: {
    what: <Trans id="auth.invite.unverified.what">Confirm your email first</Trans>,
    meaning: (
      <Trans id="auth.invite.unverified.meaning">
        Confirm your email, then open this invitation link again.
      </Trans>
    ),
  },
  mismatch: {
    what: <Trans id="auth.invite.mismatch.what">This invitation is for a different email</Trans>,
    meaning: (
      <Trans id="auth.invite.mismatch.meaning">
        You are signed in with another address. Sign out, then sign in with the address the invitation was
        sent to.
      </Trans>
    ),
  },
};
const ENDED: ReadonlySet<Outcome> = new Set(["expired", "used", "revoked", "unknown"]);

function SignOutButton({ path }: { path: string }) {
  const navigate = useNavigate();
  const session = useLoaderData<Session | null>();
  const signOut = useAction(async () => {
    try {
      await request(signedOutAnswer, "/api/auth/sign-out", { method: "POST", body: {}, envelope: false });
    } catch (error) {
      // An ended session is already signed out; anything else stays on the page and says so.
      if (!(error instanceof ApiError && error.state === "session_expired")) throw error;
    }
    forgetWorkspace();
    forgetKeptWords(session?.user.id);
    await navigate(signInPath(path));
  });
  return (
    <div className="flex flex-col items-start gap-2">
      <Button onPress={() => void signOut.run()} busy={signOut.pending} aria-disabled={signOut.pending}>
        <Trans id="shell.sign_out">Sign out</Trans>
      </Button>
      {signOut.failure ? <ErrorPanel error={signOut.failure} {...authCopy("link", signOut.failure)} /> : null}
    </div>
  );
}

const ORGANIZATION_MEMBER = {
  what: COPY.member.what,
  meaning: <Trans id="auth.invite.org_member.meaning">You can already open this organization.</Trans>,
};

// Where a person goes on from a link that already did its work.
function WayOn({ outcome, signedIn }: { outcome: Outcome; signedIn: boolean }) {
  if (outcome === "used" && !signedIn) {
    return (
      <Link to="/sign-in" className="text-link underline">
        <Trans id="system.sign_in.title">Sign in</Trans>
      </Link>
    );
  }
  if (outcome !== "used" && outcome !== "member") return null;
  return (
    <Link to="/" className="text-link underline">
      <Trans id="auth.setup.start">Go to the start page</Trans>
    </Link>
  );
}

function Notice({
  outcome,
  path,
  kind,
  signedIn,
}: {
  outcome: Outcome;
  path: string;
  kind: Kind;
  signedIn: boolean;
}) {
  const words = outcome === "member" && kind === "organization" ? ORGANIZATION_MEMBER : COPY[outcome];
  return (
    <section className="flex flex-col gap-3">
      <h2 className="font-heading text-xl">{words.what}</h2>
      <p>{words.meaning}</p>
      {ENDED.has(outcome) ? (
        <p>
          <Trans id="auth.invite.ask">Ask the person who invited you for a new invitation.</Trans>
        </p>
      ) : null}
      {outcome === "mismatch" ? <SignOutButton path={path} /> : null}
      <WayOn outcome={outcome} signedIn={signedIn} />
    </section>
  );
}

function SignedOut({
  token,
  kind,
  invitation,
  onLinkEnded,
}: {
  token: string;
  kind: Kind;
  invitation: { email: string; company_domain?: boolean | undefined };
  onLinkEnded: () => void;
}) {
  const { mail, waiting } = useInstanceMode();
  const path = KINDS[kind].prefix;
  if (waiting) {
    return <LoadingStatus shape="form" label={<Trans id="system.loading">Loading</Trans>} />;
  }
  if (!mail && !invitation.company_domain) {
    const { email } = invitation;
    return <JoinForm token={token} kind={kind} email={email} path={path} onLinkEnded={onLinkEnded} />;
  }
  return (
    <section className="flex flex-col gap-3">
      <p>
        <Trans id="auth.invite.signed_out">Sign in, or create an account, to accept this invitation.</Trans>
      </p>
      {mail ? (
        <p>
          <Trans id="auth.invite.after_sign_up">
            After you confirm your email, open the invitation link again.
          </Trans>
        </p>
      ) : null}
      <div className="flex flex-wrap gap-5">
        <Link to={signInPath(path)} className="text-link underline">
          <Trans id="system.sign_in.title">Sign in</Trans>
        </Link>
        {mail ? (
          <Link to="/sign-up" className="text-link underline">
            <Trans id="auth.sign_up.submit">Create account</Trans>
          </Link>
        ) : null}
      </div>
    </section>
  );
}

function AcceptForm({
  token,
  kind,
  onEnded,
}: {
  token: string;
  kind: Kind;
  onEnded: (outcome: Outcome) => void;
}) {
  const navigate = useNavigate();
  const { accept: endpoint, joined, prefix } = KINDS[kind];
  const accept = useAction(
    async () => {
      const landing = await request(joined, endpoint, { method: "POST", body: { token } });
      forgetInvitations(kind);
      await navigate(landing);
    },
    (error) => {
      const outcome = outcomeOf(error);
      if (outcome) onEnded(outcome);
      if (error.state === "session_expired") {
        void navigate(signInPath(prefix));
      }
    },
  );
  const failure = accept.failure && !outcomeOf(accept.failure) ? accept.failure : null;
  return (
    <Form
      onSubmit={(event) => {
        event.preventDefault();
        void accept.run();
      }}
      className="flex flex-col gap-5"
    >
      <SubmitButton testId="invite-accept" pending={accept.pending} online={accept.online}>
        <Trans id="auth.invite.accept">Accept invitation</Trans>
      </SubmitButton>
      {failure ? <ErrorPanel focusOnMount error={failure} {...authCopy("link", failure)} /> : null}
    </Form>
  );
}

export function InvitePage({ kind = "workspace" }: { kind?: Kind }) {
  const token = useInvitationToken(kind);
  return <InviteBody key={token} token={token} kind={kind} />;
}

export const OrganizationInvitePage = () => <InvitePage kind="organization" />;

function InviteBody({ token, kind }: { token: string; kind: Kind }) {
  const session = useLoaderData<Session | null>();
  const link = useInvitationLink(kind, token);
  const [refused, setRefused] = useState<Outcome | null>(null);
  const read = link.state.status === "done" ? link.state.data : null;
  const outcome = refused ?? (read && read.state !== "live" ? read.state : null);
  const path = KINDS[kind].prefix;
  // A link that can never work again is forgotten; one that waits for another account or a confirmation is kept.
  useEffect(() => {
    if (outcome && outcome !== "mismatch" && outcome !== "unverified") forgetInvitations(kind);
  }, [outcome, kind]);
  let body: ReactNode;
  if (outcome) {
    body = <Notice outcome={outcome} path={path} kind={kind} signedIn={session !== null} />;
  } else if (link.state.status === "failed") {
    const { error } = link.state;
    // Nothing was changed by a read, so a lost one is not told as unconfirmed.
    const words = outcomeUnknown(error) ? shellCopy("link", error) : authCopy("link", error);
    body = <ErrorPanel error={error} {...words} onRetry={link.refresh} />;
  } else if (read?.state !== "live") {
    const label = <Trans id="auth.invite.loading">Opening the invitation</Trans>;
    body = <LoadingStatus shape="detail" retry={link.refresh} label={label} />;
  } else {
    body = (
      <>
        <InvitedTo kind={kind} invitation={read} />
        {session ? (
          <AcceptForm token={token} kind={kind} onEnded={setRefused} />
        ) : (
          <SignedOut token={token} kind={kind} invitation={read} onLinkEnded={link.refresh} />
        )}
      </>
    );
  }
  return (
    <AuthFrame title={<Trans id="auth.invite.title">Accept your invitation</Trans>} step={outcome ?? "form"}>
      {body}
    </AuthFrame>
  );
}
