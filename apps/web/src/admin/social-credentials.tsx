import { Trans, useLingui } from "@lingui/react/macro";
import { useState } from "react";
import { Form } from "react-aria-components";
import { z } from "zod";
import { useLoad } from "../account/use-load";
import { SubmitButton } from "../auth/auth-frame";
import { useStepUp } from "../auth/step-up";
import { request } from "../http/client";
import { Button } from "../ui/button";
import { ConfirmChange, changeCopy, useChange } from "../ui/change-actions";
import { DirText } from "../ui/dir-text";
import { ErrorPanel } from "../ui/error-panel";
import { LoadingStatus } from "../ui/loading-status";
import { TextField } from "../ui/text-field";

const SOCIAL = [
  { id: "google", name: "Google" },
  { id: "github", name: "GitHub" },
] as const;
type Social = (typeof SOCIAL)[number];
const saved = z.object({ configured: z.boolean() });
const path = (id: string) => `/api/v1/admin/social-providers/${id}`;
// The server states each provider's state and the redirect address to register; the page builds neither.
export const listed = z.array(
  z.object({ id: z.string(), configured: z.boolean(), redirect_uri: z.string() }),
);

function GithubNote({ id }: { id: string }) {
  if (id !== "github") return null;
  return (
    <p className="text-sm">
      <Trans id="admin.social.github_note">
        Register an OAuth App, not a GitHub App, and ask for the user:email permission only.
      </Trans>
    </p>
  );
}

function Clear({ provider, onDone }: { provider: Social; onDone: () => void }) {
  const stepUp = useStepUp();
  const [open, setOpen] = useState(false);
  const { id, name } = provider;
  return (
    <>
      <Button data-testid={`social-clear-${id}`} onPress={() => setOpen(true)}>
        <Trans id="admin.social.clear">Remove credentials</Trans>
      </Button>
      <ConfirmChange
        title={
          <Trans id="admin.social.clear_title">
            Remove <DirText>{name}</DirText> credentials
          </Trans>
        }
        label={<Trans id="admin.social.clear_confirm">Remove credentials</Trans>}
        isOpen={open}
        onClose={() => setOpen(false)}
        onDone={onDone}
        run={async () => {
          await stepUp(() => request(saved, path(id), { method: "PUT", body: {} }));
        }}
      >
        <Trans id="admin.social.clear_body">
          Sign-in with <DirText>{name}</DirText> stops being offered. People already linked keep their account
          and their other ways to sign in.
        </Trans>
      </ConfirmChange>
    </>
  );
}

function Credentials({
  provider,
  configured,
  onSaved,
}: {
  provider: Social;
  configured: boolean;
  onSaved: () => void;
}) {
  const { t } = useLingui();
  const stepUp = useStepUp();
  const [clientId, setClientId] = useState("");
  const [secret, setSecret] = useState("");
  const [done, setDone] = useState(false);
  const save = useChange(async () => {
    const body = { client_id: clientId, client_secret: secret };
    await stepUp(() => request(saved, path(provider.id), { method: "PUT", body }));
    // The secret never stays on screen once the server has it.
    setClientId("");
    setSecret("");
    setDone(true);
    onSaved();
  });
  return (
    <Form
      onSubmit={(event) => {
        event.preventDefault();
        setDone(false);
        void save.run();
      }}
      className="flex flex-col gap-3"
    >
      <TextField
        label={t({ id: "admin.social.client_id", message: "Client ID" })}
        name={`${provider.id}-client-id`}
        testId={`social-client-id-${provider.id}`}
        placeholder={t({ id: "admin.social.ph.client_id", message: "From the provider's developer console" })}
        autoComplete="off"
        ltr
        isRequired
        maxLength={512}
        value={clientId}
        onChange={setClientId}
      />
      <TextField
        label={t({ id: "admin.social.client_secret", message: "Client secret" })}
        name={`${provider.id}-client-secret`}
        testId={`social-client-secret-${provider.id}`}
        type="password"
        autoComplete="new-password"
        ltr
        isRequired
        maxLength={1024}
        value={secret}
        onChange={setSecret}
      />
      <div className="flex flex-wrap items-center gap-3">
        <SubmitButton testId={`social-save-${provider.id}`} pending={save.pending} online={save.online}>
          {configured ? (
            <Trans id="admin.social.replace">Replace credentials</Trans>
          ) : (
            <Trans id="admin.social.save">Save credentials</Trans>
          )}
        </SubmitButton>
        {configured ? <Clear provider={provider} onDone={onSaved} /> : null}
      </div>
      <p role="status">
        {done ? (
          <Trans id="admin.social.saved">Saved. The secret is stored sealed and is not shown again.</Trans>
        ) : null}
      </p>
      {save.failure ? <ErrorPanel focusOnMount error={save.failure} {...changeCopy(save.failure)} /> : null}
    </Form>
  );
}

function ProviderCredentials({
  provider,
  configured,
  redirectUri,
  onSaved,
}: {
  provider: Social;
  configured: boolean;
  redirectUri: string;
  onSaved: () => void;
}) {
  const headingId = `social-title-${provider.id}`;
  return (
    <section aria-labelledby={headingId} className="flex max-w-prose flex-col gap-3">
      <h3 id={headingId} className="font-heading text-lg">
        <DirText>{provider.name}</DirText>
      </h3>
      <p data-testid={`social-state-${provider.id}`}>
        {configured ? (
          <Trans id="admin.social.is_set">Set. People can sign in with it.</Trans>
        ) : (
          <Trans id="admin.social.not_set">Not set. The sign-in page does not offer it.</Trans>
        )}
      </p>
      <p className="text-sm wrap-anywhere">
        <Trans id="admin.social.redirect">Redirect URI to register:</Trans>{" "}
        <DirText dir="ltr">{redirectUri}</DirText>
      </p>
      <GithubNote id={provider.id} />
      <Credentials provider={provider} configured={configured} onSaved={onSaved} />
    </section>
  );
}

/** The operator's own Google and GitHub apps for signing in; the secret is write-only. */
export function SocialCredentials() {
  const { state, reload, refresh } = useLoad(listed, "/api/v1/admin/social-providers");
  if (state.status === "loading") {
    return (
      <LoadingStatus
        label={<Trans id="system.loading">Loading</Trans>}
        shape="rows"
        retry={reload}
        reserve="min-h-24"
      />
    );
  }
  if (state.status === "failed") {
    return <ErrorPanel focusOnMount error={state.error} onRetry={reload} {...changeCopy(state.error)} />;
  }
  return (
    <section aria-labelledby="social-credentials-heading" className="flex flex-col gap-5">
      <h2 id="social-credentials-heading" className="font-heading text-xl">
        <Trans id="admin.social.title">Sign in with a provider</Trans>
      </h2>
      {SOCIAL.map((provider) => {
        const row = state.data.find((one) => one.id === provider.id);
        if (!row) return null;
        return (
          <ProviderCredentials
            key={provider.id}
            provider={provider}
            configured={row.configured}
            redirectUri={row.redirect_uri}
            onSaved={refresh}
          />
        );
      })}
    </section>
  );
}
