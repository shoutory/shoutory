import { Trans, useLingui } from "@lingui/react/macro";
import { useState } from "react";
import { Form } from "react-aria-components";
import { Link, useNavigate } from "react-router";
import { z } from "zod";
import { request } from "../http/client";
import { followReturn, safeReturnTo } from "../session/return-to";
import { Button } from "../ui/button";
import { ErrorPanel } from "../ui/error-panel";
import { TextField } from "../ui/text-field";
import { authCopy } from "./auth-copy";
import { AuthFrame, BadLink, SubmitButton, useAction } from "./auth-frame";
import { useMailedToken } from "./link-token";
import { rememberReturn, takeReturn } from "./social";

const signedIn = z.union([
  z.object({ user: z.object({ id: z.string() }) }),
  z.object({ twoFactorRedirect: z.literal(true) }),
]);
const sent = z.object({ status: z.boolean() });

const NEW_LINK_CLASS = "min-h-6 pointer-coarse:min-h-11 self-start text-link underline";

function NewLink() {
  return (
    <Link to="/sign-in" className={NEW_LINK_CLASS}>
      <Trans id="auth.link.new">Send a new link</Trans>
    </Link>
  );
}

function OtherBrowser() {
  return (
    <section className="flex flex-col gap-3">
      <h2 className="font-heading text-xl">
        <Trans id="auth.link.other_browser.what">Open this link in the browser where you asked for it</Trans>
      </h2>
      <p>
        <Trans id="auth.link.other_browser.meaning">
          A sign-in link works only in the browser that asked for it. Go back to that browser, or ask for a
          new link here.
        </Trans>
      </p>
      <NewLink />
    </section>
  );
}

export function LinkPage() {
  const token = useMailedToken();
  const navigate = useNavigate();
  const [dead, setDead] = useState(token === null);
  const [otherBrowser, setOtherBrowser] = useState(false);
  const confirm = useAction(
    async () => {
      const result = await request(signedIn, "/api/auth/magic-link/confirm", {
        method: "POST",
        body: { token },
        envelope: false,
      });
      const back = safeReturnTo(takeReturn());
      if (!("twoFactorRedirect" in result)) return followReturn(navigate, back);
      await navigate(back === "/" ? "/mfa" : `/mfa?return-to=${encodeURIComponent(back)}`);
    },
    (error) => {
      if (error.code !== "link_unusable") return;
      setDead(true);
      setOtherBrowser(error.details?.reason === "no_nonce");
    },
  );
  const title = <Trans id="auth.link.title">Sign in from your link</Trans>;
  if (dead) {
    return (
      <AuthFrame title={title} step="dead">
        {otherBrowser ? <OtherBrowser /> : <BadLink reloaded={token === null} action={<NewLink />} />}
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
        className="flex flex-col gap-5"
      >
        <p>
          <Trans id="auth.link.ready">
            Use the browser where you asked for this link, then press Sign in.
          </Trans>
        </p>
        <SubmitButton testId="link-confirm" pending={confirm.pending} online={confirm.online}>
          <Trans id="auth.link.submit">Sign in</Trans>
        </SubmitButton>
      </Form>
      {confirm.failure ? (
        <ErrorPanel focusOnMount operator error={confirm.failure} {...authCopy("link", confirm.failure)} />
      ) : null}
    </AuthFrame>
  );
}

interface EmailLinkFormProps {
  email: string;
  returnTo: string | null;
  onEmail: (value: string) => void;
  onBack: () => void;
}

// The answer is the same for every address, so it never says whether an account exists.
export function EmailLinkForm({ email, returnTo, onEmail, onBack }: EmailLinkFormProps) {
  const { t } = useLingui();
  const [asked, setAsked] = useState(false);
  const ask = useAction(async () => {
    await request(sent, "/api/auth/sign-in/magic-link", { method: "POST", body: { email }, envelope: false });
    rememberReturn(safeReturnTo(returnTo));
    setAsked(true);
  });
  return (
    <Form
      onSubmit={(event) => {
        event.preventDefault();
        void ask.run();
      }}
      className="flex flex-col gap-5"
    >
      <TextField
        label={t({ id: "auth.sign_in.email", message: "Email" })}
        name="email"
        testId="link-email"
        type="email"
        autoComplete="username"
        isRequired
        value={email}
        onChange={(value) => {
          setAsked(false);
          onEmail(value);
        }}
      />
      <SubmitButton testId="link-send" pending={ask.pending} online={ask.online}>
        {asked ? (
          <Trans id="auth.link.again">Send it again</Trans>
        ) : (
          <Trans id="auth.link.send">Send the link</Trans>
        )}
      </SubmitButton>
      <p role="status" data-testid="link-sent" className="min-h-24">
        {asked ? (
          <Trans id="auth.link.sent">
            If an account exists for that address, we sent a sign-in link. Open it in this browser. Only the
            newest link works.
          </Trans>
        ) : null}
      </p>
      {ask.failure ? (
        <ErrorPanel focusOnMount operator error={ask.failure} {...authCopy("link", ask.failure)} />
      ) : null}
      <Button onPress={onBack}>
        <Trans id="auth.link.back">Use a password instead</Trans>
      </Button>
    </Form>
  );
}
