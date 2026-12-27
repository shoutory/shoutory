import { Trans } from "@lingui/react/macro";
import { useState } from "react";
import { Form } from "react-aria-components";
import { Link } from "react-router";
import { z } from "zod";
import { type ApiError, request } from "../http/client";
import { ErrorPanel } from "../ui/error-panel";
import { authCopy } from "./auth-copy";
import { AuthFrame, BadLink, SubmitButton, useAction } from "./auth-frame";
import { useMailedToken } from "./link-token";

const confirmed = z.object({ status: z.boolean() });

// The link alone is not enough: the change is made only from a session of the account it belongs to.
const needsOwnSession = (error: ApiError) =>
  error.code === "unauthenticated" || error.details?.reason === "other_account";

function Failed({ error }: { error: ApiError }) {
  if (!needsOwnSession(error)) {
    return <ErrorPanel focusOnMount error={error} {...authCopy("link", error)} />;
  }
  return (
    <>
      <ErrorPanel
        focusOnMount
        what={<Trans id="auth.email_change.sign_in.what">Sign in to confirm the new address</Trans>}
        meaning={
          <Trans id="auth.email_change.sign_in.meaning">
            Sign in with your present address and open the link again. The link has not been used.
          </Trans>
        }
      />
      <Link to="/sign-in" className="text-link underline">
        <Trans id="system.sign_in.title">Sign in</Trans>
      </Link>
    </>
  );
}

// Opening the page changes nothing: only the button spends the link.
export function EmailChangePage() {
  const token = useMailedToken();
  const [done, setDone] = useState(false);
  const [dead, setDead] = useState(token === null);
  const confirm = useAction(
    async () => {
      await request(confirmed, "/api/auth/email-change/confirm", {
        method: "POST",
        body: { token },
        envelope: false,
      });
      setDone(true);
    },
    (error) => error.code === "link_unusable" && setDead(true),
  );
  const title = <Trans id="auth.email_change.title">Confirm your new email</Trans>;
  if (dead) {
    return (
      <AuthFrame title={title} step="dead">
        <BadLink
          reloaded={token === null}
          action={
            <Link to="/account/security" className="text-link underline">
              <Trans id="auth.email_change.again">Ask again from Account security</Trans>
            </Link>
          }
        />
      </AuthFrame>
    );
  }
  if (done) {
    return (
      <AuthFrame title={title} step="done">
        <p role="status">
          <Trans id="auth.email_change.done">
            Your sign-in address was changed. Sign in with the new one from now on.
          </Trans>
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
          void confirm.run();
        }}
      >
        <SubmitButton testId="email-change-confirm" pending={confirm.pending} online={confirm.online}>
          <Trans id="auth.email_change.submit">Confirm the new address</Trans>
        </SubmitButton>
      </Form>
      {confirm.failure ? <Failed error={confirm.failure} /> : null}
    </AuthFrame>
  );
}
