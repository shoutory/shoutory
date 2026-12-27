import { Trans, useLingui } from "@lingui/react/macro";
import { useState } from "react";
import { Form } from "react-aria-components";
import { Link } from "react-router";
import { z } from "zod";
import { request } from "../http/client";
import { Banner } from "../ui/banner";
import { ErrorPanel } from "../ui/error-panel";
import { LoadingStatus } from "../ui/loading-status";
import { TextField } from "../ui/text-field";
import { AdminCommand } from "./admin-command";
import { authCopy } from "./auth-copy";
import { AuthFrame, SubmitButton, useAction } from "./auth-frame";
import { useInstanceMode } from "./instance-mode";
import { keptInvitationToken } from "./invitation-token";
import { NewPasswordField, useNewPassword } from "./new-password";

// The answer is alike for a new, a known and a closed address, so only its shape is checked.
const created = z.object({ user: z.object({ emailVerified: z.boolean() }) });

// A password account is confirmed by a mailed link, so without mail the form could never finish.
function NoMail() {
  return (
    <section className="flex flex-col gap-3" data-testid="sign-up-no-mail">
      <p>
        <Trans id="auth.sign_up.no_mail">
          Signing up with a password needs mail, and mail is not set up on this server. Ask the person who
          runs it to set up mail.
        </Trans>
      </p>
      <Link to="/sign-in" className="text-link underline">
        <Trans id="system.sign_in.title">Sign in</Trans>
      </Link>
    </section>
  );
}

// An installation with no admin takes no sign-up, so the form would promise what cannot happen.
function NoAdmin() {
  return (
    <section className="flex flex-col gap-3" data-testid="sign-up-no-admin">
      <p>
        <Trans id="auth.sign_up.no_admin">
          This installation has no admin yet, so nobody can sign up. Run this on the server and open the link
          it prints:
        </Trans>
      </p>
      <AdminCommand />
    </section>
  );
}

function SignUpStep({ sent, onSent }: { sent: boolean; onSent: () => void }) {
  const { open, admin, mail, waiting } = useInstanceMode();
  if (sent) {
    return (
      <>
        <p role="status" data-testid="sign-up-sent">
          <Trans id="auth.sign_up.sent">
            Check your email. If this address can sign up, we sent a link to confirm it.
          </Trans>
        </p>
        <Link to="/sign-in" className="text-link underline">
          <Trans id="system.sign_in.title">Sign in</Trans>
        </Link>
      </>
    );
  }
  // A form shown before the answer could be taken away while it is filled in.
  if (waiting) {
    return <LoadingStatus shape="form" label={<Trans id="system.loading">Loading</Trans>} />;
  }
  if (!admin) return <NoAdmin />;
  if (!mail) return <NoMail />;
  return (
    <>
      {open ? null : (
        <Banner tone="info" announce={false}>
          <Trans id="auth.sign_up.closed">
            This installation is invitation-only. If you were invited, use the address the invitation was sent
            to.
          </Trans>
        </Banner>
      )}
      <SignUpForm onSent={onSent} />
    </>
  );
}

function SignUpForm({ onSent }: { onSent: () => void }) {
  const { t } = useLingui();
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const password = useNewPassword();
  const signUp = useAction(async () => {
    const invitation = keptInvitationToken();
    const body = {
      name,
      email,
      password: password.value,
      ...(invitation === undefined ? {} : { invitation_token: invitation }),
    };
    await request(created, "/api/auth/sign-up/email", { method: "POST", body, envelope: false });
    onSent();
  }, password.clearIfRefused);
  const submit = () => {
    if (password.check()) void signUp.run();
  };
  return (
    <>
      <Form
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
        className="flex flex-col gap-5"
      >
        <TextField
          label={t({ id: "auth.sign_up.name", message: "Name" })}
          name="name"
          testId="sign-up-name"
          autoComplete="name"
          isRequired
          value={name}
          onChange={setName}
        />
        <TextField
          label={t({ id: "auth.sign_in.email", message: "Email" })}
          name="email"
          testId="sign-up-email"
          type="email"
          autoComplete="email"
          isRequired
          value={email}
          onChange={setEmail}
        />
        <NewPasswordField
          label={t({ id: "auth.sign_in.password", message: "Password" })}
          testId="sign-up-password"
          {...password.props}
        />
        <SubmitButton testId="sign-up-submit" pending={signUp.pending} online={signUp.online}>
          <Trans id="auth.sign_up.submit">Create account</Trans>
        </SubmitButton>
      </Form>
      {signUp.failure ? (
        <ErrorPanel
          focusOnMount
          error={signUp.failure}
          onRetry={submit}
          {...authCopy("sign-up", signUp.failure)}
        />
      ) : null}
    </>
  );
}

export function SignUpPage() {
  const [sent, setSent] = useState(false);
  return (
    <AuthFrame
      title={<Trans id="auth.sign_up.title">Create your account</Trans>}
      step={sent ? "sent" : "form"}
    >
      <SignUpStep sent={sent} onSent={() => setSent(true)} />
    </AuthFrame>
  );
}
