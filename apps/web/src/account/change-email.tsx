import { Trans, useLingui } from "@lingui/react/macro";
import { useState } from "react";
import { Form } from "react-aria-components";
import { useRouteLoaderData } from "react-router";
import { z } from "zod";
import { authCopy, type Words } from "../auth/auth-copy";
import { SubmitButton, useAction } from "../auth/auth-frame";
import { readBare, useSocialProviders } from "../auth/social";
import { useStepUp } from "../auth/step-up";
import { type ApiError, request } from "../http/client";
import { SESSION_ROUTE_ID, type Session } from "../session/session";
import { DirText } from "../ui/dir-text";
import { ErrorPanel } from "../ui/error-panel";
import { TextField } from "../ui/text-field";
import { linked } from "./linked-accounts";
import { useLoad } from "./use-load";

const sent = z.object({ status: z.boolean() });

const REFUSED: Readonly<Record<string, Words>> = {
  sso_required: {
    what: <Trans id="account.email.sso.what">A company sign-in manages this address</Trans>,
    meaning: (
      <Trans id="account.email.sso.meaning">
        A company signs in the people of your current address or the new one, so the change cannot be made
        here. Nothing was changed.
      </Trans>
    ),
  },
  same_address: {
    what: <Trans id="account.email.same.what">That is already your sign-in email</Trans>,
    meaning: <Trans id="account.email.same.meaning">Enter a different address. Nothing was sent.</Trans>,
  },
  no_password: {
    what: <Trans id="account.email.no_password.what">Set a password first</Trans>,
    meaning: (
      <Trans id="account.email.no_password.meaning">
        The new address signs in with a password. Ask for a reset link to set one, then try again.
      </Trans>
    ),
  },
};
const copyFor = (error: ApiError): Words =>
  REFUSED[error.details?.reason ?? ""] ?? REFUSED[error.code] ?? authCopy("link", error);

// What a change keeps and what it ends, said before anything is sent.
function Effects() {
  const { i18n } = useLingui();
  const accounts = useLoad(linked, "/api/auth/social/accounts", 0, readBare);
  const { state: offered } = useSocialProviders();
  const names = new Map((offered.status === "done" ? offered.data : []).map((one) => [one.id, one.name]));
  const rows = accounts.state.status === "done" ? accounts.state.data.accounts : [];
  const staying = new Intl.ListFormat(i18n.locale).format(
    rows.map((row) => names.get(row.provider) ?? row.provider),
  );
  return (
    <ul className="flex max-w-prose list-disc flex-col gap-1 ps-5 text-sm">
      {accounts.state.status === "failed" ? (
        <li>
          <Trans id="account.email.social_unread">
            We could not check which other sign-ins are linked to your account. Any that are stay linked.
          </Trans>
        </li>
      ) : null}
      {staying === "" ? null : (
        <li>
          <Trans id="account.email.social_stays">
            Signing in with <DirText>{staying}</DirText> stays linked to your account.
          </Trans>
        </li>
      )}
      <li>
        <Trans id="account.email.grants_stay">Apps, agents and API keys you allowed keep working.</Trans>
      </li>
      <li>
        <Trans id="account.email.ends">
          Once the new address is confirmed, your other devices are signed out and invitations sent to your
          old address stop working.
        </Trans>
      </li>
    </ul>
  );
}

function AskForm() {
  const { t } = useLingui();
  const stepUp = useStepUp();
  const [address, setAddress] = useState("");
  const [done, setDone] = useState(false);
  const ask = useAction(async () => {
    await stepUp(() =>
      request(sent, "/api/auth/email-change", {
        method: "POST",
        body: { newEmail: address.trim() },
        envelope: false,
      }),
    );
    setDone(true);
  });
  return (
    <Form
      onSubmit={(event) => {
        event.preventDefault();
        setDone(false);
        void ask.run();
      }}
      className="flex flex-col gap-5"
    >
      <TextField
        label={t({ id: "account.email.new", message: "New email" })}
        name="newEmail"
        testId="change-email-new"
        type="email"
        autoComplete="email"
        isRequired
        value={address}
        onChange={(value) => {
          setAddress(value);
          setDone(false);
        }}
      />
      <SubmitButton testId="change-email-send" pending={ask.pending} online={ask.online}>
        <Trans id="account.email.send">Send the confirmation link</Trans>
      </SubmitButton>
      <p role="status" data-testid="change-email-sent">
        {done ? (
          <Trans id="account.email.sent">
            We sent a link to the new address. Your sign-in email stays the same until you confirm it there.
          </Trans>
        ) : null}
      </p>
      {ask.failure ? <ErrorPanel focusOnMount error={ask.failure} {...copyFor(ask.failure)} /> : null}
    </Form>
  );
}

export function ChangeEmail() {
  const { user } = useRouteLoaderData(SESSION_ROUTE_ID) as Session;
  return (
    <section aria-labelledby="change-email-heading" className="flex flex-col gap-5">
      <h2 id="change-email-heading" className="font-heading text-xl">
        <Trans id="account.email.title">Sign-in email</Trans>
      </h2>
      <p data-testid="change-email-current">
        <DirText>{user.email}</DirText>
      </p>
      <Effects />
      <AskForm />
    </section>
  );
}
