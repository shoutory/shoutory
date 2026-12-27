import { Trans, useLingui } from "@lingui/react/macro";
import { useState } from "react";
import { Form } from "react-aria-components";
import { Link, useNavigate } from "react-router";
import { z } from "zod";
import { type ApiError, request } from "../http/client";
import { signInPath } from "../session/return-to";
import { ErrorPanel } from "../ui/error-panel";
import { TextField } from "../ui/text-field";
import { authCopy } from "./auth-copy";
import { SubmitButton, useAction } from "./auth-frame";
import { forgetInvitations, type InvitationKind } from "./invitation-token";
import { NewPasswordField, useNewPassword } from "./new-password";

const joined = z.object({ status: z.boolean() });
const signedIn = z.object({ user: z.object({ email: z.string() }) });

function SignInLink({ to }: { to: string }) {
  return (
    <Link to={to} className="text-link underline">
      <Trans id="system.sign_in.title">Sign in</Trans>
    </Link>
  );
}

// A refused password has words of its own, those of the pages that set one.
function JoinFailure({ error }: { error: ApiError }) {
  const screen = error.details?.reason === "password_breached" ? "reset" : "link";
  return <ErrorPanel focusOnMount error={error} {...authCopy(screen, error)} />;
}

/** With no mail nobody can confirm an address, so whoever holds the link makes the account here and joins. */
export function JoinForm({
  token,
  kind,
  email,
  path,
  onLinkEnded,
}: {
  token: string;
  kind: InvitationKind;
  email: string;
  path: string;
  onLinkEnded: () => void;
}) {
  const { t } = useLingui();
  const navigate = useNavigate();
  const [name, setName] = useState("");
  const password = useNewPassword();
  const signIn = useAction(async () => {
    const body = { email, password: password.value };
    await request(signedIn, "/api/auth/sign-in/email", { method: "POST", body, envelope: false });
    await navigate("/");
  });
  const join = useAction(
    async () => {
      const body = { kind, token, name, password: password.value };
      await request(joined, "/api/auth/invite/join", { method: "POST", body, envelope: false });
      forgetInvitations(kind);
      await signIn.run();
    },
    (error) => {
      password.clearIfRefused(error);
      if (error.code === "link_unusable") onLinkEnded();
    },
  );
  const submit = () => {
    if (password.check()) void join.run();
  };
  // The account is made and only the sign-in failed: the form would now be refused.
  if (signIn.failure) {
    return (
      <div className="flex flex-col items-start gap-3">
        <ErrorPanel focusOnMount error={signIn.failure} {...authCopy("sign-in", signIn.failure)} />
        <SignInLink to="/sign-in" />
      </div>
    );
  }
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
          testId="invite-join-name"
          autoComplete="name"
          isRequired
          value={name}
          onChange={setName}
        />
        <NewPasswordField
          label={t({ id: "auth.sign_in.password", message: "Password" })}
          testId="invite-join-password"
          {...password.props}
        />
        <SubmitButton testId="invite-join" pending={join.pending || signIn.pending} online={join.online}>
          <Trans id="auth.invite.join">Create account and join</Trans>
        </SubmitButton>
      </Form>
      {join.failure ? <JoinFailure error={join.failure} /> : null}
      <SignInLink to={signInPath(path)} />
    </>
  );
}
