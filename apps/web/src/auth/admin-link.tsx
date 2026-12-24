import { Trans, useLingui } from "@lingui/react/macro";
import { type ReactNode, useEffect, useState } from "react";
import { Form } from "react-aria-components";
import { Link } from "react-router";
import { z } from "zod";
import { ApiError, request } from "../http/client";
import { readSession } from "../session/session";
import { ErrorPanel } from "../ui/error-panel";
import { LoadingStatus } from "../ui/loading-status";
import { TextField } from "../ui/text-field";
import { AdminCommand } from "./admin-command";
import { authCopy } from "./auth-copy";
import { AuthFrame, SubmitButton, useAction } from "./auth-frame";
import { usePrintedToken } from "./link-token";
import { NewPasswordField, useNewPassword } from "./new-password";

const used = z.object({ status: z.boolean() });

// Who is signed in, or nothing: a failed read leaves the signed-out form, and the server decides.
function useSignedInAs(): string | null | undefined {
  const [email, setEmail] = useState<string | null>();
  useEffect(() => {
    let current = true;
    readSession().then(
      (found) => current && setEmail(found.user.email),
      (error: unknown) => {
        if (!(error instanceof ApiError)) throw error;
        if (current) setEmail(null);
      },
    );
    return () => {
      current = false;
    };
  }, []);
  return email;
}

interface Uses {
  readonly token: string;
  readonly onUsed: () => void;
  readonly onDead: () => void;
}

function useLinkUse(
  { token, onUsed, onDead }: Uses,
  fields: () => Record<string, string>,
  refused?: (error: ApiError) => void,
) {
  return useAction(
    async () => {
      const body = { token, ...fields() };
      await request(used, "/api/auth/admin-link", { method: "POST", body, envelope: false });
      onUsed();
    },
    (error) => (error.code === "link_unusable" ? onDead() : refused?.(error)),
  );
}

function LinkForm({
  use,
  check,
  submit,
  children,
}: {
  use: ReturnType<typeof useLinkUse>;
  check?: () => boolean;
  submit: ReactNode;
  children?: ReactNode;
}) {
  const run = () => {
    if (check?.() ?? true) void use.run();
  };
  return (
    <>
      <Form
        onSubmit={(event) => {
          event.preventDefault();
          run();
        }}
        className="flex flex-col gap-5"
      >
        {children}
        <SubmitButton testId="admin-link-submit" pending={use.pending} online={use.online}>
          {submit}
        </SubmitButton>
      </Form>
      {use.failure ? (
        <ErrorPanel focusOnMount error={use.failure} onRetry={run} {...authCopy("admin-link", use.failure)} />
      ) : null}
    </>
  );
}

function NewAdmin(uses: Uses) {
  const { t } = useLingui();
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const password = useNewPassword();
  const use = useLinkUse(uses, () => ({ name, email, password: password.value }), password.clearIfRefused);
  return (
    <LinkForm
      use={use}
      check={password.check}
      submit={<Trans id="auth.admin_link.create">Create the admin account</Trans>}
    >
      <TextField
        label={t({ id: "auth.sign_up.name", message: "Name" })}
        name="name"
        testId="admin-link-name"
        autoComplete="name"
        isRequired
        value={name}
        onChange={setName}
      />
      <TextField
        label={t({ id: "auth.sign_in.email", message: "Email" })}
        name="email"
        testId="admin-link-email"
        type="email"
        autoComplete="email"
        isRequired
        value={email}
        onChange={setEmail}
      />
      <NewPasswordField
        label={t({ id: "auth.sign_in.password", message: "Password" })}
        testId="admin-link-password"
        {...password.props}
      />
    </LinkForm>
  );
}

function NewPassword(uses: Uses) {
  const { t } = useLingui();
  const password = useNewPassword();
  const use = useLinkUse(uses, () => ({ password: password.value }), password.clearIfRefused);
  return (
    <LinkForm
      use={use}
      check={password.check}
      submit={<Trans id="auth.admin_link.set_password">Set the password</Trans>}
    >
      <p>
        <Trans id="auth.admin_link.recover">
          This link sets a new password for one account, makes it an admin and signs it out everywhere.
        </Trans>
      </p>
      <NewPasswordField
        label={t({ id: "auth.reset.password", message: "New password" })}
        testId="admin-link-password"
        {...password.props}
      />
    </LinkForm>
  );
}

function ThisAccount({ email, ...uses }: Uses & { email: string }) {
  const use = useLinkUse(uses, () => ({}));
  return (
    <LinkForm use={use} submit={<Trans id="auth.admin_link.promote">Make this account an admin</Trans>}>
      <p>
        <Trans id="auth.admin_link.signed_in">
          You are signed in as <bdi>{email}</bdi>.
        </Trans>
      </p>
    </LinkForm>
  );
}

// A recovery link is made for one address, so its command names one.
function Dead({ recovers }: { recovers: boolean }) {
  return (
    <section className="flex flex-col gap-3">
      <h2 className="font-heading text-xl">
        <Trans id="auth.bad_link.what">This link cannot be used</Trans>
      </h2>
      <p>
        <Trans id="auth.admin_link.dead">
          It may have expired, been used, or been replaced by a newer link. Run this on the server for a new
          one:
        </Trans>
      </p>
      <AdminCommand forAccount={recovers} />
    </section>
  );
}

function Done({ signedIn }: { signedIn: boolean }) {
  return (
    <>
      <p role="status" data-testid="admin-link-done">
        <Trans id="auth.admin_link.done">This account is now an admin.</Trans>
      </p>
      <Link to={signedIn ? "/" : "/sign-in"} className="text-link underline">
        {signedIn ? (
          <Trans id="auth.admin_link.continue">Continue</Trans>
        ) : (
          <Trans id="system.sign_in.title">Sign in</Trans>
        )}
      </Link>
    </>
  );
}

function Ready({ email, recovers, ...uses }: Uses & { email: string | null; recovers: boolean }) {
  return (
    <>
      {recovers ? (
        <NewPassword {...uses} />
      ) : email === null ? (
        <NewAdmin {...uses} />
      ) : (
        <ThisAccount {...uses} email={email} />
      )}
      <p className="text-sm">
        <Trans id="auth.admin_link.no_undo">There is no undo for this on screen.</Trans>
      </p>
    </>
  );
}

// Opening the page changes nothing: only the button uses the link.
export function AdminLinkPage() {
  const token = usePrintedToken();
  const email = useSignedInAs();
  const [done, setDone] = useState(false);
  const [dead, setDead] = useState(token === null);
  // The first letter says which form the link needs; the server decides by what it stored.
  const recovers = token?.startsWith("r.") === true;
  const title = recovers ? (
    <Trans id="auth.admin_link.recover_title">Recover an account</Trans>
  ) : (
    <Trans id="auth.admin_link.title">Make an admin account</Trans>
  );
  const step = dead ? "dead" : done ? "done" : "form";
  const uses = { token: token ?? "", onUsed: () => setDone(true), onDead: () => setDead(true) };
  return (
    <AuthFrame title={title} step={step}>
      {dead ? (
        <Dead recovers={recovers} />
      ) : done ? (
        <Done signedIn={!recovers && typeof email === "string"} />
      ) : email === undefined ? (
        <LoadingStatus shape="form" label={<Trans id="auth.admin_link.loading">Opening the link</Trans>} />
      ) : (
        <Ready {...uses} email={email} recovers={recovers} />
      )}
    </AuthFrame>
  );
}
