import { Trans, useLingui } from "@lingui/react/macro";
import { useState } from "react";
import { Form } from "react-aria-components";
import { Link } from "react-router";
import { z } from "zod";
import { request } from "../http/client";
import { ErrorPanel } from "../ui/error-panel";
import { authCopy } from "./auth-copy";
import { AuthFrame, BadLink, SubmitButton, useAction } from "./auth-frame";
import { useMailedToken } from "./link-token";
import { NewPasswordField, useNewPassword } from "./new-password";

const chosen = z.object({ status: z.boolean() });
const NEW_LINK = (
  <Link to="/forgot" className="text-link underline">
    <Trans id="auth.reset.new_link">Send a new link</Trans>
  </Link>
);

// Where the mailed link of an account nobody confirmed lands: its reader becomes the only one who can sign in.
export function ChoosePasswordPage() {
  const { t } = useLingui();
  const token = useMailedToken();
  const password = useNewPassword();
  const [done, setDone] = useState(false);
  const [dead, setDead] = useState(token === null);
  const choose = useAction(
    async () => {
      const body = { token, newPassword: password.value };
      await request(chosen, "/api/auth/choose-password", { method: "POST", body, envelope: false });
      setDone(true);
    },
    (error) => {
      password.clearIfRefused(error);
      if (error.code === "link_unusable") {
        password.clear();
        setDead(true);
      }
    },
  );
  const title = <Trans id="auth.choose_password.title">Choose your password</Trans>;
  if (dead) {
    return (
      <AuthFrame title={title} step="dead">
        <BadLink reloaded={token === null} action={NEW_LINK} />
      </AuthFrame>
    );
  }
  if (done) {
    return (
      <AuthFrame title={title} step="done">
        <p role="status">
          <Trans id="auth.choose_password.done">Your password is set. You can sign in with it.</Trans>
        </p>
        <Link to="/sign-in" className="text-link underline">
          <Trans id="system.sign_in.title">Sign in</Trans>
        </Link>
      </AuthFrame>
    );
  }
  return (
    <AuthFrame title={title}>
      <Form
        onSubmit={(event) => {
          event.preventDefault();
          if (password.check()) void choose.run();
        }}
        className="flex flex-col gap-5"
      >
        <NewPasswordField
          label={t({ id: "auth.reset.password", message: "New password" })}
          {...password.props}
        />
        <p>
          <Trans id="auth.choose_password.ends">
            This signs you out everywhere and turns off two-step sign-in, API keys and connected apps of this
            account.
          </Trans>
        </p>
        <SubmitButton pending={choose.pending} online={choose.online}>
          <Trans id="auth.reset.submit">Set new password</Trans>
        </SubmitButton>
      </Form>
      {choose.failure ? (
        <ErrorPanel focusOnMount operator error={choose.failure} {...authCopy("reset", choose.failure)} />
      ) : null}
    </AuthFrame>
  );
}
