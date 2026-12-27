import { Trans, useLingui } from "@lingui/react/macro";
import { useRef, useState } from "react";
import { Form } from "react-aria-components";
import { Link, useLocation, useNavigate, useSearchParams } from "react-router";
import { z } from "zod";
import { request } from "../http/client";
import { authorizeReturnOf, followReturn, safeReturnTo } from "../session/return-to";
import { Button } from "../ui/button";
import { ErrorPanel } from "../ui/error-panel";
import { TextField } from "../ui/text-field";
import { authCopy } from "./auth-copy";
import { AuthFrame, SubmitButton, useAction, useActions } from "./auth-frame";
import { useInstanceMode } from "./instance-mode";
import { EmailLinkForm } from "./link";
import { SocialButtons } from "./social";
import { SsoEntry } from "./sso";

const answer = z.union([
  z.object({ user: z.object({ id: z.string() }) }),
  z.object({ twoFactorRedirect: z.literal(true) }),
]);
const sent = z.object({ status: z.boolean() });

// Only this page puts the button for a new link under the message.
const AskBelow = () => (
  <Trans id="auth.copy.unverified.below">Your address is not confirmed yet. Ask for a link below.</Trans>
);

// The password that was just typed goes along: it tells the server this is the account's owner.
function ResendLink({ email, password }: { email: string; password: string }) {
  const [resent, setResent] = useState(false);
  const resend = useAction(async () => {
    await request(sent, "/api/auth/send-verification-email", {
      method: "POST",
      body: { email, ...(password === "" ? {} : { password }) },
      envelope: false,
    });
    setResent(true);
  });
  return (
    <div className="flex flex-col items-start gap-2">
      <Button onPress={() => void resend.run()} busy={resend.pending} aria-disabled={resend.pending}>
        <Trans id="auth.sign_in.resend">Send the link again</Trans>
      </Button>
      {resent ? (
        <p role="status">
          <Trans id="auth.sign_in.resent">We sent the link again.</Trans>
        </p>
      ) : null}
      {resend.failure ? (
        <ErrorPanel operator error={resend.failure} {...authCopy("sign-in", resend.failure)} />
      ) : null}
    </div>
  );
}

async function credentialsStep(email: string, password: string, returnTo: string | null): Promise<string> {
  const result = await request(answer, "/api/auth/sign-in/email", {
    method: "POST",
    body: { email, password },
    envelope: false,
  });
  if (!("twoFactorRedirect" in result)) return safeReturnTo(returnTo);
  return returnTo === null ? "/mfa" : `/mfa?return-to=${encodeURIComponent(returnTo)}`;
}

interface Credentials {
  email: string;
  onEmail: (value: string) => void;
  password: string;
  onPassword: (value: string) => void;
}

function CredentialFields({ email, onEmail, password, onPassword }: Credentials) {
  const { t } = useLingui();
  return (
    <>
      <TextField
        label={t({ id: "auth.sign_in.email", message: "Email" })}
        name="email"
        testId="sign-in-email"
        type="email"
        autoComplete="username"
        isRequired
        value={email}
        onChange={onEmail}
      />
      <TextField
        label={t({ id: "auth.sign_in.password", message: "Password" })}
        name="password"
        testId="sign-in-password"
        type="password"
        autoComplete="current-password"
        isRequired
        value={password}
        onChange={onPassword}
      />
    </>
  );
}

// The sign-up link waits for the answer: an instance that is closed must not show one for a moment. Without mail a
// sign-up could never be finished, so no link leads to it.
function WaysOff({ resetNeeded }: { resetNeeded: boolean }) {
  const { open, mail, waiting } = useInstanceMode();
  return (
    <div className="flex flex-col items-start gap-2">
      <Link to="/forgot" className="text-link underline">
        {resetNeeded ? (
          <Trans id="auth.sign_in.reset">Reset your password</Trans>
        ) : (
          <Trans id="auth.sign_in.forgot">Forgot your password?</Trans>
        )}
      </Link>
      {open && mail && !waiting ? (
        <Link to="/sign-up" className="text-link underline">
          <Trans id="auth.sign_in.sign_up">Create an account</Trans>
        </Link>
      ) : null}
    </div>
  );
}

export function SignInPage() {
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const { search } = useLocation();
  const returnTo = params.get("return-to") ?? authorizeReturnOf(search);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [byLink, setByLink] = useState(false);
  const submit = useRef<HTMLButtonElement>(null);
  const company = useActions();

  const signIn = useAction(
    async () => followReturn(navigate, await credentialsStep(email, password, returnTo)),
    // An unavailable server never saw the password: it stays, and Retry sends it again. It stays for an unconfirmed
    // address too, for the link to be sent again.
    (error) => error.state !== "maintenance" && error.code !== "email_not_verified" && setPassword(""),
  );

  const failure = signIn.failure;
  const title = <Trans id="system.sign_in.title">Sign in</Trans>;
  if (byLink) {
    return (
      <AuthFrame title={title} step="link">
        <EmailLinkForm email={email} returnTo={returnTo} onEmail={setEmail} onBack={() => setByLink(false)} />
      </AuthFrame>
    );
  }
  return (
    <AuthFrame title={title}>
      <Form
        onSubmit={(event) => {
          event.preventDefault();
          if (company.busy === null) void signIn.run();
        }}
        className="flex flex-col gap-5"
      >
        <CredentialFields email={email} onEmail={setEmail} password={password} onPassword={setPassword} />
        <SubmitButton testId="sign-in-submit" ref={submit} pending={signIn.pending} online={signIn.online}>
          <Trans id="auth.sign_in.submit">Sign in</Trans>
        </SubmitButton>
      </Form>
      {failure ? (
        <ErrorPanel
          focusOnMount
          operator
          error={failure}
          onRetry={() => {
            // The panel goes while Retry runs; focus waits on the submit button, not on the page.
            submit.current?.focus();
            void signIn.run();
          }}
          {...authCopy("sign-in", failure)}
          {...(failure.code === "email_not_verified" ? { meaning: <AskBelow /> } : {})}
        />
      ) : null}
      <Button data-testid="sign-in-by-link" onPress={() => setByLink(true)}>
        <Trans id="auth.sign_in.by_link">Email me a sign-in link</Trans>
      </Button>
      <SsoEntry email={email} returnTo={returnTo} actions={company} otherBusy={signIn.pending} />
      <SocialButtons returnTo={returnTo} />
      {failure?.code === "email_not_verified" ? <ResendLink email={email} password={password} /> : null}
      <WaysOff resetNeeded={failure?.code === "password_reset_required"} />
    </AuthFrame>
  );
}
